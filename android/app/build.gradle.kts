plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "bg.backyardultra.misho"
    compileSdk = 34
    defaultConfig {
        applicationId = "bg.backyardultra.misho"
        minSdk = 26
        targetSdk = 34
        versionCode = (System.getenv("GITHUB_RUN_NUMBER") ?: "1").toInt()
        versionName = "1." + (System.getenv("GITHUB_RUN_NUMBER") ?: "0")
    }
    val ks = file("ci.keystore")   // създава се в GitHub Actions и се пази в кеша там – не е в хранилището
    signingConfigs {
        create("rel") {
            if (ks.exists()) { storeFile = ks; storePassword = System.getenv("KS_PASS") ?: "android"; keyAlias = "misho"; keyPassword = System.getenv("KS_PASS") ?: "android" }
        }
    }
    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = if (ks.exists()) signingConfigs.getByName("rel") else signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.exifinterface:exifinterface:1.3.7")
}
