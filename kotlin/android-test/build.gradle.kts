plugins {
    id("com.android.library") version "8.13.2"
    kotlin("android") version "2.2.21"
    kotlin("plugin.serialization") version "2.2.21"
}

android {
    namespace = "org.olliefms.sdk.androidtest"
    compileSdk = 36

    defaultConfig {
        // The tests' names have spaces, which Android takes from 30 on. The SDK itself needs 26.
        minSdk = 30
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_11
        targetCompatibility = JavaVersion.VERSION_11
    }

    packaging {
        resources.excludes += setOf("META-INF/LICENSE*", "META-INF/AL2.0", "META-INF/LGPL2.1")
    }

    sourceSets["androidTest"].kotlin.srcDir("../sdk/src/test/kotlin")
}

kotlin {
    compilerOptions {
        jvmTarget.set(org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_11)
    }
}

// It needs a real server, and JUnit 5.
tasks.withType<org.jetbrains.kotlin.gradle.tasks.KotlinCompile>().configureEach {
    exclude("**/IntegrationTest.kt")
    // The tests use some of the SDK's internals.
    friendPaths.from(libraries)
}

dependencies {
    androidTestImplementation("org.olliefms:sdk")
    androidTestImplementation(kotlin("test-junit"))
    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.10.2")
    androidTestImplementation("com.squareup.okhttp3:mockwebserver:4.12.0")
}
