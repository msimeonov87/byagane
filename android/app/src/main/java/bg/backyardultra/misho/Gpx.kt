package bg.backyardultra.misho

import kotlin.math.*

/** GPX → дължина и кодиран (polyline) опростен трак – като в /admin. */
object Gpx {
    fun parse(txt: String): List<DoubleArray> {
        val re = Regex("<(?:trkpt|rtept)\\b([^>]*)>"); val la = Regex("lat=[\"']([-\\d.]+)"); val lo = Regex("lon=[\"']([-\\d.]+)")
        return re.findAll(txt).mapNotNull { m -> val a = la.find(m.groupValues[1]); val b = lo.find(m.groupValues[1]); if (a != null && b != null) doubleArrayOf(a.groupValues[1].toDouble(), b.groupValues[1].toDouble()) else null }.toList()
    }
    fun hav(a: DoubleArray, b: DoubleArray): Double { val r = PI / 180; val x = sin((b[0] - a[0]) * r / 2).pow(2) + cos(a[0] * r) * cos(b[0] * r) * sin((b[1] - a[1]) * r / 2).pow(2); return 12742000 * asin(sqrt(x)) }
    fun length(p: List<DoubleArray>): Double { var s = 0.0; for (i in 1 until p.size) s += hav(p[i - 1], p[i]); return s }
    fun simplify(p: List<DoubleArray>, eps: Double): List<DoubleArray> {
        if (p.size < 3) return p
        val k = 111320 * cos(p[0][0] * PI / 180); val P = p.map { doubleArrayOf(it[1] * k, it[0] * 110540) }; val keep = BooleanArray(p.size); keep[0] = true; keep[p.size - 1] = true
        val st = ArrayDeque<IntArray>(); st.add(intArrayOf(0, p.size - 1))
        while (st.isNotEmpty()) {
            val (i, j) = st.removeLast().let { it[0] to it[1] }; val ax = P[i][0]; val ay = P[i][1]; val dx = P[j][0] - ax; val dy = P[j][1] - ay; val L = hypot(dx, dy)
            var m = -1; var md = 0.0
            for (q in i + 1 until j) { val d = if (L < 1) hypot(P[q][0] - ax, P[q][1] - ay) else abs(dy * (P[q][0] - ax) - dx * (P[q][1] - ay)) / L; if (d > md) { md = d; m = q } }
            if (md > eps && m > 0) { keep[m] = true; st.add(intArrayOf(i, m)); st.add(intArrayOf(m, j)) }
        }
        return p.filterIndexed { q, _ -> keep[q] }
    }
    fun encode(p: List<DoubleArray>): String {
        val sb = StringBuilder(); var pa = 0L; var pb = 0L
        fun e(v0: Long) { var v = if (v0 < 0) (v0 shl 1).inv() else (v0 shl 1); while (v >= 32) { sb.append(((32 or (v and 31).toInt()) + 63).toChar()); v = v shr 5 }; sb.append((v.toInt() + 63).toChar()) }
        for (q in p) { val a = Math.round(q[0] * 1e5); val b = Math.round(q[1] * 1e5); e(a - pa); e(b - pb); pa = a; pb = b }
        return sb.toString()
    }
}
