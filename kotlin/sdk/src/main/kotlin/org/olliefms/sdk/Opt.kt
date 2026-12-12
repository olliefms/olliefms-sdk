package org.olliefms.sdk

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder

/**
 * A field of a partial update (a PATCH body): [Absent] leaves the field as it
 * is, [Value] sets it, and `Value(null)` clears a field that can be cleared.
 *
 * ```
 * client.trips.update(id, TripPatch(truckId = Opt.Value(truckId), notes = Opt.Value(null)))
 * ```
 */
@Serializable(with = OptSerializer::class)
public sealed class Opt<out T> {
    /** Not sent: the server keeps the field as it is. */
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

/** Absent properties are left out because they equal their default; see [OllieJson]. */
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
