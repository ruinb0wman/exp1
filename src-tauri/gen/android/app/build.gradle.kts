import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("rust")
}

val tauriProperties = Properties().apply {
    val propFile = file("tauri.properties")
    if (propFile.exists()) {
        propFile.inputStream().use { load(it) }
    }
}

android {
    compileSdk = 36
    // 显式指定已安装的 build-tools，避免 AGP 8.11.0 回落到默认的 35.0.0
    // （本机只有 36.0.0，缺失的 35.0.0 又因 /opt/android-sdk 不可写 + 无 licenses 而无法自动下载）
    buildToolsVersion = "36.0.0"
    namespace = "com.ruinb0w.exp1"
    defaultConfig {
        manifestPlaceholders["usesCleartextTraffic"] = "false"
        applicationId = "com.ruinb0w.exp1"
        minSdk = 24
        targetSdk = 36
        versionCode = tauriProperties.getProperty("tauri.android.versionCode", "1").toInt()
        versionName = tauriProperties.getProperty("tauri.android.versionName", "1.0")
    }
    signingConfigs {
        create("release") {
            // CI 用 secrets 注入（见 .github/workflows/build.yml）；本地缺省仍是调试 keystore
            storeFile = file(
                System.getenv("EXP1_KEYSTORE_FILE")
                    ?: (System.getProperty("user.home") + "/.android/debug.keystore")
            )
            storePassword = System.getenv("EXP1_KEYSTORE_PASSWORD") ?: "android"
            keyAlias = System.getenv("EXP1_KEY_ALIAS") ?: "androiddebugkey"
            keyPassword = System.getenv("EXP1_KEY_PASSWORD") ?: "android"
        }
    }

    buildTypes {
        getByName("debug") {
            // 调试包独立包名，避免覆盖已安装的 release 包（com.ruinb0w.exp1）
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isDebuggable = true
            isJniDebuggable = true
            isMinifyEnabled = false
            packaging {                jniLibs.keepDebugSymbols.add("*/arm64-v8a/*.so")
                jniLibs.keepDebugSymbols.add("*/armeabi-v7a/*.so")
                jniLibs.keepDebugSymbols.add("*/x86/*.so")
                jniLibs.keepDebugSymbols.add("*/x86_64/*.so")
            }
        }
        getByName("release") {
            manifestPlaceholders["usesCleartextTraffic"] = "true"
            isMinifyEnabled = true
            signingConfig = signingConfigs.getByName("release")
            proguardFiles(
                *fileTree(".") { include("**/*.pro") }
                    .plus(getDefaultProguardFile("proguard-android-optimize.txt"))
                    .toList().toTypedArray()
            )
        }
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }
    buildFeatures {
        buildConfig = true
    }
}

rust {
    rootDirRel = "../../../"
}

dependencies {
    implementation("androidx.webkit:webkit:1.14.0")
    implementation("androidx.appcompat:appcompat:1.7.1")
    implementation("androidx.activity:activity-ktx:1.10.1")
    implementation("com.google.android.material:material:1.12.0")
    testImplementation("junit:junit:4.13.2")
    androidTestImplementation("androidx.test.ext:junit:1.1.4")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.5.0")
}

apply(from = "tauri.build.gradle.kts")