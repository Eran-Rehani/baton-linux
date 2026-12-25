# Keep kotlinx.serialization models
-keepattributes *Annotation*, InnerClasses
-dontnote kotlinx.serialization.AnnotationsKt
-keepclassmembers class kotlinx.serialization.json.** {
    *** Companion;
}
-keep,includedescriptorclasses class io.github.eranrehani.baton.**$$serializer { *; }

# Tink (via androidx.security:security-crypto) references compile-only ErrorProne annotations
-dontwarn com.google.errorprone.annotations.**
