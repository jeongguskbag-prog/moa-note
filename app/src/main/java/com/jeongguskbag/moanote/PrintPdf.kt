package com.jeongguskbag.moanote

import java.io.BufferedOutputStream
import java.io.OutputStream
import java.util.Locale

/**
 * 쪽 그림(JPEG)들을 고른 종이 크기에 맞춘 인쇄용 PDF 로 씀. 안드로이드 기능을 쓰지 않아 PC 에서도 시험할 수 있음.
 * 그림을 풀지 않고 그대로 담아 쪽이 많아도 메모리를 적게 씀. 단위는 포인트(1/72인치)
 */
object PrintPdf {
    class Page(val jpeg: ByteArray, val w: Int, val h: Int)
    class Paper(val w: Float, val h: Float, val left: Float, val top: Float, val right: Float, val bottom: Float)

    fun write(to: OutputStream, pages: List<Page>, paper: Paper) {
        val out = BufferedOutputStream(to, 1 shl 16)
        var len = 0L
        val at = LongArray(3 + pages.size * 3)
        fun put(b: ByteArray) { out.write(b); len += b.size }
        fun put(s: String) = put(s.toByteArray(Charsets.ISO_8859_1))
        fun obj(n: Int, body: () -> Unit) { at[n] = len; put("$n 0 obj\n"); body(); put("\nendobj\n") }
        put("%PDF-1.4\n")
        obj(1) { put("<< /Type /Catalog /Pages 2 0 R >>") }
        obj(2) { put("<< /Type /Pages /Kids [${pages.indices.joinToString(" ") { "${3 + it * 3} 0 R" }}] /Count ${pages.size} >>") }
        pages.forEachIndexed { i, p ->
            val n = 3 + i * 3
            val draw = "q ${place(p, paper)} cm /Im0 Do Q"
            obj(n) { put("<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${f(paper.w)} ${f(paper.h)}] /Resources << /XObject << /Im0 ${n + 2} 0 R >> >> /Contents ${n + 1} 0 R >>") }
            obj(n + 1) { put("<< /Length ${draw.length} >>\nstream\n$draw\nendstream") }
            obj(n + 2) {
                put("<< /Type /XObject /Subtype /Image /Width ${p.w} /Height ${p.h} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.size} >>\nstream\n")
                put(p.jpeg); put("\nendstream")
            }
        }
        val xref = len
        put("xref\n0 ${at.size}\n0000000000 65535 f \n")
        for (k in 1 until at.size) put(String.format(Locale.ROOT, "%010d 00000 n \n", at[k]))
        put("trailer\n<< /Size ${at.size} /Root 1 0 R >>\nstartxref\n$xref\n%%EOF\n")
        out.flush()
    }

    /** 여백 안에 꽉 차게 가운데로. 쪽과 종이의 방향이 다르면 90도 돌림 */
    private fun place(p: Page, a: Paper): String {
        val aw = maxOf(1f, a.w - a.left - a.right)
        val ah = maxOf(1f, a.h - a.top - a.bottom)
        val turn = p.w != p.h && (p.w > p.h) != (aw > ah)
        val w = if (turn) p.h else p.w
        val h = if (turn) p.w else p.h
        val s = minOf(aw / w, ah / h)
        val dw = w * s; val dh = h * s
        val x = a.left + (aw - dw) / 2; val y = a.bottom + (ah - dh) / 2
        return if (turn) "0 ${f(dh)} ${f(-dw)} 0 ${f(x + dw)} ${f(y)}" else "${f(dw)} 0 0 ${f(dh)} ${f(x)} ${f(y)}"
    }
    private fun f(v: Float) = String.format(Locale.ROOT, "%.2f", v)
}
