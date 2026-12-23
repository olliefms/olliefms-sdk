package org.olliefms.sdk

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder

/**
 * A field of something sent, where leaving it out and sending null can mean
 * different things. [Absent] leaves it out: a PATCH keeps the field as it is, and
 * the server may fill it in on a new record. [Value] sets it, and `Value(null)`
 * clears it or says there is none.
 *
 * ```
 * client.trips.update(id, TripPatch(truckId = Opt.Value(truckId), notes = Opt.Value(null)))
 * ```
 */
@Serializable(with = OptSerializer::class)
public sealed class Opt<out T> {
    /** Not sent. */
    public object Absent : Opt<Nothing>() {
        override fun toString(): String = "Absent"
    }

    /** Sent as given. */
    public data class Value<out T>(val value: T) : Opt<T>()

    public companion object {
        /** `Opt.of(x)` is `Opt.Value(x)`. */
        public fun <T> of(value: T): Opt<T> = Value(value)
    }
}

/** `Opt.Value(this)`, or [Opt.Absent] when null: for a value you may not have. */
public fun <T : Any> T?.orAbsent(): Opt<T?> = if (this == null) Opt.Absent else Opt.Value(this)

/** The value, or null when it is absent or null. An `Opt` itself is never null, so compare this. */
public fun <T : Any> Opt<T?>.orNull(): T? = (this as? Opt.Value)?.value

/** Absent properties are left out because they equal their default; see RequestJson. */
public class OptSerializer<T>(private val valueSerializer: KSerializer<T>) : KSerializer<Opt<T>> {
    override val descriptor: SerialDescriptor = valueSerializer.descriptor

    override fun serialize(encoder: Encoder, value: Opt<T>) {
        when (value) {
            is Opt.Value -> encoder.encodeSerializableValue(valueSerializer, value.value)
            Opt.Absent -> error("Opt.Absent is never encoded: the property is left out")
        }
    }

    override fun deserialize(decoder: Decoder): Opt<T> = Opt.Value(decoder.decodeSerializableValue(valueSerializer))
}
