package org.olliefms.sdk

import java.util.regex.PatternSyntaxException
import kotlin.test.Test
import kotlin.test.assertFailsWith

class RuntimeTest {
    // What once broke every call on Android. Should it compile here, these tests no longer run on Android's engine.
    @Test
    fun `refuses an expression that Java takes`() {
        assertFailsWith<PatternSyntaxException> { Regex("^\\{(\\w+)}$") }
    }
}
