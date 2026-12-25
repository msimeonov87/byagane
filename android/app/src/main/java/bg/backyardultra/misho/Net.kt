package bg.backyardultra.misho

import java.net.HttpURLConnection
import java.net.URL

object Net {
    /** Връща (код, тяло); при липса на връзка код = -1. */
    fun req(url: String, method: String = "GET", body: ByteArray? = null, type: String = "application/json", timeout: Int = 20000): Pair<Int, String> {
        return try {
            val c = URL(url).openConnection() as HttpURLConnection
            c.connectTimeout = timeout; c.readTimeout = timeout; c.requestMethod = method
            c.setRequestProperty("User-Agent", "MishoLive-Android")
            if (body != null) { c.doOutput = true; c.setRequestProperty("Content-Type", type); c.outputStream.use { it.write(body) } }
            val code = c.responseCode
            val txt = try { (if (code in 200..299) c.inputStream else c.errorStream)?.bufferedReader()?.use { it.readText() } ?: "" } catch (e: Exception) { "" }
            c.disconnect(); Pair(code, txt)
        } catch (e: Exception) { Pair(-1, e.message ?: "") }
    }
}
