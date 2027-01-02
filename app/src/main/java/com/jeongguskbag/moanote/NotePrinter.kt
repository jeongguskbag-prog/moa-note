package com.jeongguskbag.moanote

import android.content.Context
import android.os.Bundle
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintDocumentInfo
import android.print.PrintManager
import java.io.FileOutputStream
import java.util.concurrent.Executor

/** 안드로이드 인쇄 창에 쪽 그림들을 내줌. 종이 크기·방향을 바꾸면 그 종이에 맞춰 다시 만듦 */
class NotePrinter(private val title: String, private val pages: List<PrintPdf.Page>, private val io: Executor) : PrintDocumentAdapter() {
    private var paper = PrintPdf.Paper(595f, 842f, 0f, 0f, 0f, 0f)

    /** 인쇄 창을 띄움. 인쇄 기능이 없는 기기면 false */
    fun show(activity: Context, wide: Boolean): Boolean {
        val pm = activity.getSystemService(Context.PRINT_SERVICE) as? PrintManager ?: return false
        val a4 = PrintAttributes.MediaSize.ISO_A4
        pm.print(title, this, PrintAttributes.Builder().setMediaSize(if (wide) a4.asLandscape() else a4.asPortrait()).build())
        return true
    }

    override fun onLayout(old: PrintAttributes?, now: PrintAttributes, cancel: CancellationSignal, done: LayoutResultCallback, extras: Bundle?) {
        if (cancel.isCanceled) { done.onLayoutCancelled(); return }
        val m = now.mediaSize ?: PrintAttributes.MediaSize.ISO_A4
        val e = now.minMargins ?: PrintAttributes.Margins.NO_MARGINS
        fun pt(mils: Int) = mils * 72f / 1000f // 1밀 = 1/1000인치
        paper = PrintPdf.Paper(pt(m.widthMils), pt(m.heightMils), pt(e.leftMils), pt(e.topMils), pt(e.rightMils), pt(e.bottomMils))
        done.onLayoutFinished(
            PrintDocumentInfo.Builder("$title.pdf").setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT).setPageCount(pages.size).build(),
            old != now)
    }

    override fun onWrite(ranges: Array<out PageRange>, to: ParcelFileDescriptor, cancel: CancellationSignal, done: WriteResultCallback) {
        val p = paper
        io.execute {
            try {
                FileOutputStream(to.fileDescriptor).use { PrintPdf.write(it, pages, p) }
                if (cancel.isCanceled) done.onWriteCancelled() else done.onWriteFinished(arrayOf(PageRange.ALL_PAGES))
            } catch (e: Exception) {
                done.onWriteFailed(e.message)
            }
        }
    }
}
