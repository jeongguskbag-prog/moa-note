package com.jeongguskbag.moanote

import android.Manifest
import android.annotation.SuppressLint
import android.content.pm.PackageManager
import android.os.Build
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewClientCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.Locale
import java.util.concurrent.Executors

/**
 * 모아노트: WebView 하나에 노트 화면(assets/www, 웹)을 띄우고, 파일 가져오기·저장·보내기만 안드로이드가 맡는다.
 * - 화면과 엔진은 https://appassets.androidplatform.net/assets/www/ 에서 제공 (WebViewAssetLoader)
 * - 가져온 파일은 /__doc__/current 로 넘겨줌 (큰 파일도 문자열 변환 없이)
 * - 노트는 WebView 의 IndexedDB(앱 전용 저장 공간)에 저장
 * - 현장에서 함께 쓰기(Collab.kt): 근처 휴대폰끼리 직접 연결 또는 같은 와이파이 안의 PC 서버. 외부 인터넷 서버로는 보내지 않음
 */
class MainActivity : AppCompatActivity() {

    private lateinit var web: WebView
    private val io = Executors.newSingleThreadExecutor()

    /** 현장에서 함께 쓰기: 받은 메시지·상태를 웹(moaApp.collab.ev)으로 */
    private val collab by lazy {
        Collab(this) { type, json -> js("window.moaApp && moaApp.collab && moaApp.collab.ev(${JSONObject.quote(type)}, ${JSONObject.quote(json)})") }
    }
    private var afterPerms: (() -> Unit)? = null
    private val askPerms = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { res ->
        val then = afterPerms; afterPerms = null
        if (res.values.all { it }) then?.invoke()
        else js("moaApp.collab.ev('state', ${JSONObject.quote(JSONObject().put("state", "error").put("msg", getString(R.string.nearby_perm_denied)).toString())})")
    }
    /** 근처 연결에 필요한 권한 (안드로이드 버전마다 다름). 다 있으면 바로, 없으면 물어본 뒤 */
    private fun withNearbyPerms(then: () -> Unit) = runOnUiThread {
        val need = mutableListOf<String>()
        if (Build.VERSION.SDK_INT >= 31) need += listOf(Manifest.permission.BLUETOOTH_ADVERTISE, Manifest.permission.BLUETOOTH_CONNECT, Manifest.permission.BLUETOOTH_SCAN)
        if (Build.VERSION.SDK_INT >= 33) need += Manifest.permission.NEARBY_WIFI_DEVICES
        if (Build.VERSION.SDK_INT <= 32) need += Manifest.permission.ACCESS_FINE_LOCATION
        val missing = need.filter { ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED }
        if (missing.isEmpty()) then() else { afterPerms = then; askPerms.launch(missing.toTypedArray()) }
    }

    /** 소리로 읽기 (기기의 TTS 엔진). 처음 쓸 때 켬 */
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private val ttsPending = mutableListOf<() -> Unit>()

    private fun withTts(token: Int, then: (TextToSpeech) -> Unit) {
        tts?.let { if (ttsReady) { then(it); return } }
        ttsPending += { tts?.let(then) }
        if (tts != null) return
        tts = TextToSpeech(this) { status ->
            val t = tts
            if (status != TextToSpeech.SUCCESS || t == null) {
                ttsPending.clear(); tts = null
                js("moaApp.onSpeakError($token, ${JSONObject.quote("소리로 읽기를 켜지 못했어요. 설정 → 일반 → 글자 읽어주기(TTS)를 확인해 주세요")})")
                return@TextToSpeech
            }
            val r = t.setLanguage(Locale.KOREAN)
            if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) {
                js("moaApp.onSpeakError($token, ${JSONObject.quote("한국어 음성이 없어요. 설정 → 일반 → 글자 읽어주기(TTS) → 음성 데이터에서 한국어를 받아 주세요")})")
            }
            t.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(id: String) {}
                override fun onDone(id: String) { endOf(id)?.let { js("moaApp.onSpeakDone($it)") } }
                @Deprecated("Deprecated in Java")
                override fun onError(id: String) { endOf(id)?.let { js("moaApp.onSpeakError($it, '')") } }
                override fun onError(id: String, errorCode: Int) { endOf(id)?.let { js("moaApp.onSpeakError($it, '')") } }
            })
            ttsReady = true
            ttsPending.toList().forEach { it() }; ttsPending.clear()
        }
    }
    /** "e:토큰" 은 한 덩어리의 마지막 표시 */
    private fun endOf(id: String): Int? = if (id.startsWith("e:")) id.substring(2).toIntOrNull() else null

    @Volatile private var docBytes: ByteArray = ByteArray(0)
    private var pendingSave: ByteArray? = null
    private var pendingOpen: Pair<Uri, String?>? = null
    private var pageReady = false

    /** 노트로 가져올 파일: HWP·HWPX·PDF·사진 (여러 개 가능) */
    private val importDocs = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { uris ->
        if (uris.isNullOrEmpty()) return@registerForActivityResult
        loadUris(uris)
    }

    /** HWP 원본 고치기 화면(웹)의 그림 넣기·서명용 <input type=file> → 사진 고르기 */
    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val pickContent = registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        fileCallback?.onReceiveValue(if (uri != null) arrayOf(uri) else null)
        fileCallback = null
    }

    /** 손상 사진 찍기: 휴대폰의 카메라 앱을 불러 앱 전용 임시 폴더(cache/photo)에 받음 (카메라 권한 없이) */
    private var photoUri: Uri? = null
    private val takePhoto = registerForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val uri = photoUri
        photoUri = null
        fileCallback?.onReceiveValue(if (ok && uri != null) arrayOf(uri) else null)
        fileCallback = null
    }
    private fun launchCamera() {
        val dir = File(cacheDir, "photo").apply { deleteRecursively(); mkdirs() }
        val uri = FileProvider.getUriForFile(this, "$packageName.files", File(dir, "photo_${System.currentTimeMillis()}.jpg"))
        photoUri = uri
        takePhoto.launch(uri)
    }

    /** 저장할 때 파일 이름과 형식(MIME)을 함께 넘기는 "다른 이름으로 저장" */
    private class CreateDoc : ActivityResultContract<Pair<String, String>, Uri?>() {
        override fun createIntent(context: Context, input: Pair<String, String>): Intent =
            Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(input.second)
                .putExtra(Intent.EXTRA_TITLE, input.first)

        override fun parseResult(resultCode: Int, intent: Intent?): Uri? =
            if (resultCode == RESULT_OK) intent?.data else null
    }

    private val createDoc = registerForActivityResult(CreateDoc()) { uri ->
        val bytes = pendingSave
        pendingSave = null
        if (uri == null || bytes == null) { js("moaApp.onSaved(false, '')"); return@registerForActivityResult }
        io.execute {
            try {
                contentResolver.openOutputStream(uri, "wt")?.use { it.write(bytes) } ?: throw IllegalStateException("cannot open output")
                js("moaApp.onSaved(true, ${JSONObject.quote(displayName(uri) ?: "document")})")
            } catch (e: Exception) {
                js("moaApp.onSaved(false, ${JSONObject.quote(e.message ?: e.javaClass.simpleName)})")
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)
        web = findViewById(R.id.web)

        // 상태 표시줄·내비게이션 바·키보드에 화면이 가리지 않게 여백을 줌
        ViewCompat.setOnApplyWindowInsetsListener(findViewById(R.id.root)) { v, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.ime())
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            WindowInsetsCompat.CONSUMED
        }

        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .addPathHandler("/__collab__/") { path ->
                WebResourceResponse("text/plain", "utf-8", ByteArrayInputStream(collab.take(path.trim('/')))).apply {
                    responseHeaders = mapOf("Cache-Control" to "no-store")
                }
            }
            .addPathHandler("/__doc__/") { _ ->
                WebResourceResponse("application/octet-stream", null, ByteArrayInputStream(docBytes)).apply {
                    responseHeaders = mapOf("Cache-Control" to "no-store")
                }
            }
            .build()

        web.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            setSupportZoom(false)
        }
        web.webViewClient = object : WebViewClientCompat() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (request.url.host == WebViewAssetLoader.DEFAULT_DOMAIN) return false
                runCatching { startActivity(Intent(Intent.ACTION_VIEW, request.url)) }
                return true
            }
        }
        web.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                fileCallback?.onReceiveValue(null)
                fileCallback = callback
                val type = params.acceptTypes.firstOrNull { it.isNotBlank() } ?: "*/*"
                // 여기서 false 를 돌려주면 WebView 가 callback 을 다시 쓰므로, 실패해도 직접 끝내고 true 를 돌려줌
                runCatching { if (params.isCaptureEnabled) launchCamera() else pickContent.launch(type) }.onFailure {
                    fileCallback = null; callback.onReceiveValue(null)
                    toast(getString(R.string.no_picker))
                }
                return true
            }
        }
        web.addJavascriptInterface(Host(), "MoaHost")
        web.loadUrl("https://${WebViewAssetLoader.DEFAULT_DOMAIN}/assets/www/index.html")

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                when {
                    web.url?.endsWith("/www/index.html") == false && web.canGoBack() -> web.goBack()
                    pageReady -> web.evaluateJavascript("moaApp.handleBack()", null)
                    else -> finish()
                }
            }
        })

        handleViewIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleViewIntent(intent)
    }

    /** 다른 앱(파일 관리자, 메신저)에서 "열기"·"공유"로 받은 문서를 새 노트로 가져옴 */
    private fun handleViewIntent(intent: Intent?) {
        val uri: Uri? = when (intent?.action) {
            Intent.ACTION_VIEW -> intent.data
            Intent.ACTION_SEND -> @Suppress("DEPRECATION") intent.getParcelableExtra(Intent.EXTRA_STREAM)
            else -> null
        }
        if (uri == null) return
        if (pageReady) loadUris(listOf(uri)) else pendingOpen = uri to intent?.type
    }

    /** 파일들을 차례로 읽어 웹으로 넘김 (하나씩: 웹이 읽고 나서 다음 것) */
    private fun loadUris(uris: List<Uri>) {
        io.execute {
            for (uri in uris) {
                try {
                    // 고르자마자 화면에 "읽는 중" 을 띄움 (큰 파일도 반응이 있게)
                    js("window.moaApp && moaApp.hostReading && moaApp.hostReading(${JSONObject.quote(displayName(uri) ?: "")})")
                    val out = ByteArrayOutputStream()
                    contentResolver.openInputStream(uri)?.use { input ->
                        val buf = ByteArray(64 * 1024)
                        var total = 0L
                        while (true) {
                            val n = input.read(buf)
                            if (n < 0) break
                            total += n
                            if (total > MAX_BYTES) throw IllegalStateException(getString(R.string.too_large))
                            out.write(buf, 0, n)
                        }
                    } ?: throw IllegalStateException("cannot read")
                    val name = displayName(uri) ?: "document"
                    val mime = contentResolver.getType(uri) ?: ""
                    val done = java.util.concurrent.CountDownLatch(1)
                    importDone = done
                    docBytes = out.toByteArray()
                    js("moaApp.importFromHost(${JSONObject.quote(name)}, ${JSONObject.quote(mime)})")
                    // 웹이 다 가져올 때까지 기다림 (최대 3분)
                    done.await(180, java.util.concurrent.TimeUnit.SECONDS)
                } catch (e: Exception) {
                    js("window.moaApp && moaApp.hostReading && moaApp.hostReading(null)")
                    runOnUiThread { toast(getString(R.string.open_failed, e.message ?: e.javaClass.simpleName)) }
                }
            }
        }
    }
    @Volatile private var importDone: java.util.concurrent.CountDownLatch? = null

    private fun displayName(uri: Uri): String? = runCatching {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
    }.getOrNull()

    private fun js(code: String) = runOnUiThread { web.evaluateJavascript(code, null) }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

    /** 웹(app.js)에서 window.MoaHost 로 부르는 함수들 */
    inner class Host {
        @JavascriptInterface
        fun onReady() = runOnUiThread {
            pageReady = true
            pendingOpen?.let { pendingOpen = null; loadUris(listOf(it.first)) }
        }

        /** 노트로 가져올 파일 고르기. 형식 이름(MIME)으로 HWP·PDF·사진만 고를 수 있게 함 */
        @JavascriptInterface
        fun importFile() = runOnUiThread { importDocs.launch(IMPORT_MIME_TYPES) }

        /** 웹이 가져오기를 마쳤다고 알림 → 다음 파일 */
        @JavascriptInterface
        fun importFinished() { importDone?.countDown() }

        @JavascriptInterface
        fun saveFile(base64: String, name: String, mime: String) {
            val bytes = Base64.decode(base64, Base64.DEFAULT)
            runOnUiThread {
                pendingSave = bytes
                createDoc.launch(name to mime)
            }
        }

        /** 프린트: 쪽 그림을 하나씩 받아 모은 뒤 안드로이드 인쇄 창을 띄움 */
        private var printTitle = ""
        private var printPages = ArrayList<PrintPdf.Page>()
        @JavascriptInterface
        fun printBegin(title: String) { printTitle = title; printPages = ArrayList() }
        @JavascriptInterface
        fun printPage(base64: String, w: Int, h: Int) { printPages.add(PrintPdf.Page(Base64.decode(base64, Base64.DEFAULT), w, h)) }
        @JavascriptInterface
        fun printShow(wide: Boolean) {
            val printer = NotePrinter(printTitle, printPages, io)
            printPages = ArrayList()
            runOnUiThread {
                val ok = runCatching { printer.show(this@MainActivity, wide) }.getOrDefault(false)
                if (!ok) toast(getString(R.string.no_print))
            }
        }

        /** PDF 를 다른 앱(삼성 노트, 카카오톡, 메일…)으로 보냄 */
        @JavascriptInterface
        fun sharePdf(base64: String, name: String) {
            val bytes = Base64.decode(base64, Base64.DEFAULT)
            io.execute {
                try {
                    val dir = File(cacheDir, "share").apply { deleteRecursively(); mkdirs() }
                    val safe = name.replace(Regex("[\\\\/:*?\"<>|]"), "_")
                    val file = File(dir, safe).apply { writeBytes(bytes) }
                    val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.files", file)
                    val send = Intent(Intent.ACTION_SEND)
                        .setType("application/pdf")
                        .putExtra(Intent.EXTRA_STREAM, uri)
                        .putExtra(Intent.EXTRA_TITLE, safe)
                        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    runOnUiThread { startActivity(Intent.createChooser(send, safe)) }
                } catch (e: Exception) {
                    runOnUiThread { toast(getString(R.string.share_failed, e.message ?: e.javaClass.simpleName)) }
                }
            }
        }

        @JavascriptInterface
        fun exit() = runOnUiThread { finish() }

        /** [{"t": 글} | {"p": 쉬는 ms}] 를 차례로 읽음. 다 읽으면 moaApp.onSpeakDone(token) */
        @JavascriptInterface
        fun speak(json: String, rate: Float, token: Int) = runOnUiThread {
            withTts(token) { t ->
                t.setSpeechRate(rate.coerceIn(0.5f, 2f))
                val parts = runCatching { JSONArray(json) }.getOrElse { JSONArray() }
                var mode = TextToSpeech.QUEUE_FLUSH
                for (i in 0 until parts.length()) {
                    val o = parts.optJSONObject(i) ?: continue
                    if (o.has("t")) t.speak(o.getString("t"), mode, null, "u:$token:$i")
                    else t.playSilentUtterance((o.optLong("p", 200) / rate).toLong().coerceIn(30, 3000), mode, "u:$token:$i")
                    mode = TextToSpeech.QUEUE_ADD
                }
                t.playSilentUtterance(1, mode, "e:$token")
            }
        }

        @JavascriptInterface
        fun stopSpeak() = runOnUiThread { tts?.stop() }

        // ---- 현장에서 함께 쓰기 ----
        @JavascriptInterface
        fun collabNearbyHost(name: String, label: String) = withNearbyPerms { collab.nearbyHost(name, label) }
        @JavascriptInterface
        fun collabNearbyFind(name: String) = withNearbyPerms { collab.nearbyFind(name) }
        @JavascriptInterface
        fun collabNearbyJoin(endpoint: String, name: String) = withNearbyPerms { collab.nearbyJoin(endpoint, name) }
        @JavascriptInterface
        fun collabLan(addr: String, room: String, name: String) = collab.lan(addr, room, name)
        @JavascriptInterface
        fun collabSend(to: String, json: String) = collab.send(to, json)
        @JavascriptInterface
        fun collabAdmit(endpoint: String) = collab.admit(endpoint)
        @JavascriptInterface
        fun collabKick(endpoint: String) = collab.kick(endpoint)
        @JavascriptInterface
        fun collabStop() = collab.stop()
    }

    override fun onDestroy() {
        tts?.stop(); tts?.shutdown(); tts = null
        collab.shutdown()
        web.removeJavascriptInterface("MoaHost")
        web.destroy()
        io.shutdown()
        super.onDestroy()
    }

    private companion object {
        const val MAX_BYTES = 100L * 1024 * 1024
        // 모든 파일을 고를 수 있게 함. 형식 이름(MIME)을 여러 개 주면 기기(파일 선택 화면)에 따라
        // 캐드(.dxf·.dwg)·삼성 노트처럼 형식 이름이 없는 파일이 흐리게 나와 눌러도 고를 수 없음.
        // 못 여는 파일은 웹 쪽에서 "가져올 수 없는 파일이에요" 로 알려 줌
        val IMPORT_MIME_TYPES = arrayOf("*/*")
    }
}
