// Runs the SDK's unit tests on Android, whose runtime is not a JVM: its regular
// expressions are ICU's, for one. A build of its own, so that building the SDK
// needs no Android SDK.
rootProject.name = "olliefms-sdk-android-test"

pluginManagement {
    repositories {
        google()
        maven("https://repo1.maven.org/maven2")
        gradlePluginPortal()
    }
}

dependencyResolutionManagement {
    repositories {
        google()
        maven("https://repo1.maven.org/maven2")
    }
}

includeBuild("..")
