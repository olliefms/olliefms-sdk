package org.olliefms.sdk.positions

import java.io.File
import java.io.RandomAccessFile
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.nio.file.StandardOpenOption
import java.util.ArrayDeque
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.olliefms.sdk.OllieJson
import org.olliefms.sdk.RequestJson
import org.olliefms.sdk.models.PositionBatchPositionsItem

/** The type of one point sent to `positions.send`. */
public typealias Point = PositionBatchPositionsItem

/** Where a [PositionReporter] keeps points until the server has them, oldest first. */
public interface PositionQueue {
    /** Adds a point at the end. It must survive whatever the queue is meant to survive once this returns. */
    public suspend fun add(point: Point)

    /** The oldest points, at most [limit], without removing them. */
    public suspend fun peek(limit: Int): List<Point>

    /** Removes the [count] oldest points. */
    public suspend fun remove(count: Int)

    public suspend fun size(): Int
}

/** Keeps points in memory: for tests, or where losing them at a restart is fine. */
public class MemoryPositionQueue : PositionQueue {
    private val mutex = Mutex()
    private val points = ArrayDeque<Point>()

    override suspend fun add(point: Point): Unit = mutex.withLock { points.addLast(point) }
    override suspend fun peek(limit: Int): List<Point> = mutex.withLock { points.take(limit) }
    override suspend fun remove(count: Int): Unit = mutex.withLock { repeat(minOf(count, points.size)) { points.removeFirst() } }
    override suspend fun size(): Int = mutex.withLock { points.size }
}

/**
 * Keeps points in a folder of its own, so they outlive the app, a crash and a
 * power cut. On Android give it `File(context.filesDir, "positions")`. One
 * process, and one queue object, per folder.
 *
 * Points are lines of JSON appended to `points-<n>.jsonl`; `head` says which
 * file is current and how far into it the server has everything. A crash
 * between sending and moving the head sends some points again, which the server
 * ignores.
 */
public class FilePositionQueue internal constructor(
    private val directory: File,
    // Bytes the server already has, past which what is left moves to a new file.
    private val compactAt: Long,
) : PositionQueue {
    public constructor(directory: File) : this(directory, 1024L * 1024)

    private val mutex = Mutex()
    private val headFile = File(directory, "head")
    private var file: RandomAccessFile? = null
    private var generation = 0L
    private var head = 0L
    private var count = 0

    override suspend fun add(point: Point): Unit = locked { f ->
        val line = RequestJson.encodeToString(Point.serializer(), point) + "\n"
        val end = f.length()
        try {
            f.seek(end)
            f.write(line.toByteArray())
            f.fd.sync()
        } catch (e: java.io.IOException) {
            // A full disk: leave no half line behind.
            runCatching { f.setLength(end) }
            throw e
        }
        count++
    }

    override suspend fun peek(limit: Int): List<Point> = locked { f ->
        linesFrom(f).mapNotNull { it.point() }.take(limit).toList()
    }

    override suspend fun remove(count: Int): Unit = locked { f ->
        // Lines that do not parse were left out of peek: they go with the points around them.
        var left = count
        var to = head
        var gone = 0
        for (line in linesFrom(f)) {
            if (line.point() != null) {
                if (left == 0) break
                left--
                gone++
            }
            to = line.end
        }
        moveHead(f, to, this.count - gone)
    }

    override suspend fun size(): Int = locked { count }

    private class Line(val text: String, val end: Long) {
        fun point(): Point? = runCatching { OllieJson.decodeFromString(Point.serializer(), text) }.getOrNull()
    }

    // Reads whole lines from the head, a block at a time.
    private fun linesFrom(f: RandomAccessFile): Sequence<Line> = sequence {
        val block = ByteArray(BLOCK)
        var pending = ByteArray(0)
        var at = head
        while (true) {
            f.seek(at + pending.size)
            val n = f.read(block)
            if (n <= 0) return@sequence
            val bytes = pending + block.copyOf(n)
            var from = 0
            for (i in pending.size until bytes.size) {
                if (bytes[i] != NEWLINE) continue
                yield(Line(String(bytes, from, i - from), at + i + 1))
                from = i + 1
            }
            pending = bytes.copyOfRange(from, bytes.size)
            at += from
        }
    }

    private fun moveHead(f: RandomAccessFile, to: Long, remaining: Int) {
        if (to < compactAt && !(to == f.length() && to >= BLOCK)) {
            writeHead(generation, to)
            head = to
            count = remaining
            return
        }
        // Start a new file with what is left. The head names it only once it is
        // whole, so a crash at any point leaves one file that is right.
        val next = RandomAccessFile(pointsFile(generation + 1), "rw")
        next.setLength(0)
        f.channel.transferFully(to, next)
        next.fd.sync()
        syncDirectory()
        writeHead(generation + 1, 0)
        f.close()
        pointsFile(generation).delete()
        generation++
        file = next
        head = 0
        count = remaining
    }

    private fun java.nio.channels.FileChannel.transferFully(from: Long, to: RandomAccessFile) {
        var at = from
        while (at < size()) at += transferTo(at, size() - at, to.channel)
    }

    private fun writeHead(generation: Long, offset: Long) {
        val temp = File(directory, "head.tmp")
        temp.outputStream().use {
            it.write("$generation $offset".toByteArray())
            it.fd.sync()
        }
        Files.move(temp.toPath(), headFile.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
        syncDirectory()
    }

    // A new or renamed file is only sure to be there after a power cut once its
    // folder is written too. Not every system can: there it is left to chance.
    private fun syncDirectory() {
        runCatching { FileChannel.open(directory.toPath(), StandardOpenOption.READ).use { it.force(true) } }
    }

    private fun pointsFile(generation: Long) = File(directory, "points-$generation.jsonl")

    private fun open(): RandomAccessFile {
        file?.let { return it }
        directory.mkdirs()
        val saved = if (headFile.exists()) headFile.readText().split(" ").mapNotNull { it.toLongOrNull() } else emptyList()
        generation = saved.getOrNull(0) ?: 0
        val f = RandomAccessFile(pointsFile(generation), "rw")
        head = (saved.getOrNull(1) ?: 0).coerceAtMost(f.length())
        // A power cut can leave half a line at the end: cut it off.
        var end = head
        count = 0
        for (line in linesFrom(f)) {
            end = line.end
            if (line.point() != null) count++
        }
        if (end < f.length()) f.setLength(end)
        directory.listFiles { x -> x.name.startsWith("points-") && x != pointsFile(generation) }?.forEach { it.delete() }
        syncDirectory()
        file = f
        return f
    }

    private suspend fun <T> locked(run: (RandomAccessFile) -> T): T =
        withContext(Dispatchers.IO) { mutex.withLock { run(open()) } }

    private companion object {
        const val BLOCK = 64 * 1024
        const val NEWLINE = '\n'.code.toByte()
    }
}
