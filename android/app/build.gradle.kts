plugins {
    id("com.android.application")
}

android {
    namespace = "com.srujana.operationshub"
    compileSdk = 34

    buildFeatures {
        buildConfig = true
    }

    defaultConfig {
        applicationId = "com.srujana.operationshub"
        minSdk = 24
        targetSdk = 34
        versionCode = 14
        versionName = "1.8.5"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

val appVersionAssets = layout.buildDirectory.dir("generated/appVersionAssets")

tasks.register("writeAppVersion") {
    val outDir = appVersionAssets
    val code = android.defaultConfig.versionCode
    val name = android.defaultConfig.versionName ?: code.toString()
    outputs.dir(outDir)
    doLast {
        val dir = outDir.get().asFile
        dir.mkdirs()
        dir.resolve("version.txt").writeText("$code\n$name\n")
    }
}

android.sourceSets.getByName("main").assets.srcDir(appVersionAssets)
tasks.named("preBuild").configure { dependsOn("writeAppVersion") }

configurations.configureEach {
    exclude(group = "org.jetbrains.kotlin", module = "kotlin-stdlib-jdk7")
    exclude(group = "org.jetbrains.kotlin", module = "kotlin-stdlib-jdk8")
}

dependencies {
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity:1.9.2")
    implementation("com.journeyapps:zxing-android-embedded:4.3.0")
}
