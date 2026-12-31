package com.jeongguskbag.moanote

import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URL
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.Executors
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * PC 서버(moanote-server)와의 연결 하나. 안드로이드 기능을 쓰지 않아 PC 에서도 시험할 수 있음.
 *
 * - "192.168.0.10:8765": 같은 와이파이. 사설 IP 만 허용, 암호화 없음
 * - "1.2.3.4:8765#접속암호": 휴대폰 인터넷으로도. 모든 내용을 접속 암호로 암호화(AES-256-GCM). 서버의 secure.go 와 짝
 */
class LanLink(
    private val addr: String, private val room: String, private val name: String, private val dev: String,
    private val emit: (type: String, json: String) -> Unit,
    private val deliver: (from: String, body: ByteArray) -> Unit,
) {
    @Volatile private var on = true
    @Volatile private var conn: HttpURLConnection? = null
    @Volatile private var self = ""
    private var base = ""
    private var box: Box? = null
    private var boot = ""
    private var turn = 0L // sender 안에서만 씀
    private val sender = Executors.newSingleThreadExecutor()

    private fun state(s: String, msg: String = "") = emit("state", JSONObject().put("state", s).put("msg", msg).toString())
    /** 끊김을 한 번만 알림. 내가 끝낸 것이면 알리지 않음 */
    private fun fail(s: String, msg: String) {
        synchronized(this) { if (!on) return; on = false }
        conn?.let { c -> runCatching { c.disconnect() } }
        sender.shutdown()
        state(s, msg)
    }

    fun start() {
        Thread({ run() }, "moanote-lan").start()
    }

    fun stop() {
        synchronized(this) { on = false }
        sender.shutdown()
        val c = conn ?: return
        Thread { runCatching { c.disconnect() } }.start()
    }

    private fun run() {
        try {
            if (!room.matches(Regex("^[0-9]{6}$"))) return fail("error", "방 번호는 숫자 6자리예요")
            val code = addr.substringAfter('#', "")
            if (addr.contains('#')) {
                val c = normCode(code)
                if (c.length != 16) return fail("error", "접속 암호(# 뒤)가 맞지 않아요. PC 서버 창에 나온 한 줄을 그대로 넣어 주세요")
                box = Box(c)
            }
            base = baseUrl(addr.substringBefore('#'), box != null)
                ?: return fail("error", if (box != null) "PC 서버 주소가 맞지 않아요. PC 서버 창에 나온 한 줄을 그대로 넣어 주세요"
                    else "외부 주소에는 접속 암호가 필요해요. PC 서버를 '외부에서도'로 켜고, 창에 나온 # 까지 한 줄을 그대로 넣어 주세요")
            listen()
            fail("closed", "PC 서버와 연결이 끊겼어요")
        } catch (e: SocketTimeoutException) {
            fail("error", if (self.isEmpty()) "PC 서버가 답하지 않아요. " + hint() else "PC 서버와 연결이 끊겼어요")
        } catch (e: Refused) {
            fail("error", e.message ?: "")
        } catch (e: Exception) {
            fail("error", if (self.isEmpty()) "PC 서버에 연결하지 못했어요. " + hint() else "PC 서버와 연결이 끊겼어요")
        }
    }
    private fun hint() = if (box != null) "PC 서버가 켜져 있는지, 주소가 맞는지 확인해 주세요. PC 와 같은 와이파이라면 서버 창에 나온 192.168… 주소를 써 보세요"
        else "PC 와 같은 와이파이인지, 서버가 켜져 있는지, 주소가 맞는지 확인해 주세요"

    private class Refused(msg: String) : Exception(msg)
    private fun open(path: String) = (URL(base + path).openConnection() as HttpURLConnection).apply {
        connectTimeout = 10_000; readTimeout = 40_000; instanceFollowRedirects = false; useCaches = false
    }

    private fun listen() {
        val b = box
        val once = random()
        val c = if (b == null) {
            open("/r/$room/events?name=${enc(name)}&dev=${enc(dev)}")
        } else {
            val h = open("/x/hello").apply { readTimeout = 10_000 }
            conn = h
            boot = if (h.responseCode == 200) h.inputStream.use { String(it.readNBytesCompat(64), Charsets.US_ASCII).trim() } else ""
            if (!boot.matches(Regex("^[0-9a-f]{32}$"))) throw Refused("이 서버는 외부 접속용이 아니에요. PC 서버를 최신 것으로 바꾸고 '외부에서도'로 켜 주세요")
            open("/x/events").apply {
                setRequestProperty("X-M", b64(b.seal("events", JSONObject().put("boot", boot).put("room", room).put("name", name).put("dev", dev).put("c", once).toString().toByteArray())))
            }
        }
        c.setRequestProperty("Accept", "text/event-stream")
        conn = c
        if (!on) return
        when (val r = c.responseCode) {
            200 -> {}
            401 -> throw Refused(if (b == null) "이 서버는 접속 암호가 필요해요. PC 서버 창에 나온 # 까지 한 줄을 그대로 넣어 주세요" else "접속 암호가 맞지 않아요. PC 서버 창에 나온 한 줄을 그대로 넣어 주세요")
            409 -> throw Refused("방이 가득 찼어요 (최대 4명)")
            else -> throw Refused("PC 서버 응답이 이상해요 ($r)")
        }
        var seq = 0
        BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8), 1 shl 16).use { r ->
            while (on) {
                val line = r.readLine() ?: break
                if (!line.startsWith("data: ")) continue
                var s = line.substring(6)
                if (b != null) s = String(b.open("$once|${++seq}", Base64.getUrlDecoder().decode(s)), Charsets.UTF_8)
                if (!on) break
                val o = JSONObject(s)
                when (o.optString("sys")) {
                    "hello" -> { self = o.getString("id"); state("connected") }
                    "members" -> emit("peers", JSONObject().put("self", self).put("hub", o.optString("hub")).put("list", o.optJSONArray("list") ?: JSONArray()).toString())
                    else -> deliver(o.optString("from"), o.optString("msg").toByteArray(Charsets.UTF_8))
                }
            }
        }
    }

    fun send(to: String, body: ByteArray) {
        if (!on || self.isEmpty()) return
        runCatching {
            sender.execute {
                // 휴대폰 인터넷은 잠깐씩 끊기므로 다시 보냄. 끝내 못 보내면 끊긴 것으로 알림 (다시 들어오면 합쳐짐)
                for (wait in longArrayOf(1000, 3000, 0)) {
                    if (!on) return@execute
                    val code = try { post(to, body) } catch (e: IOException) { 0 }
                    if (code in 200..299 || code == 413) return@execute
                    if (code == 403 || code == 401) break
                    if (wait > 0) Thread.sleep(wait)
                }
                fail("closed", "PC 서버와 연결이 끊겼어요")
            }
        }
    }

    private fun post(to: String, body: ByteArray): Int {
        val b = box
        val c: HttpURLConnection
        val out: ByteArray
        if (b == null) {
            c = open("/r/$room/send?id=$self" + if (to.isNotEmpty()) "&to=${enc(to)}" else "")
            out = body
        } else {
            val k = random()
            c = open("/x/send")
            c.setRequestProperty("X-M", b64(b.seal("send", JSONObject().put("boot", boot).put("room", room).put("id", self).put("to", to)
                .put("n", ++turn).put("len", body.size).put("c", k).toString().toByteArray())))
            out = b.seal("body|$k", body)
        }
        c.requestMethod = "POST"; c.doOutput = true; c.readTimeout = 60_000
        c.setFixedLengthStreamingMode(out.size)
        c.setRequestProperty("Content-Type", "application/octet-stream")
        try {
            c.outputStream.use { it.write(out) }
            return c.responseCode
        } finally { c.disconnect() }
    }

    /** 접속 암호로 잠그고 여는 상자. 보내는 쪽마다 열쇠가 다름 */
    class Box(code: String) {
        private val master = MessageDigest.getInstance("SHA-256").digest("moanote-relay-1\n$code".toByteArray())
        private fun key(label: String) = SecretKeySpec(Mac.getInstance("HmacSHA256").apply { init(SecretKeySpec(master, "HmacSHA256")) }.doFinal(label.toByteArray()), "AES")
        private val out = key("c2s")
        private val inn = key("s2c")
        fun seal(aad: String, plain: ByteArray): ByteArray {
            val iv = ByteArray(12).also { rnd.nextBytes(it) }
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, out, GCMParameterSpec(128, iv)); updateAAD(aad.toByteArray()) }
            return iv + c.doFinal(plain)
        }
        fun open(aad: String, sealed: ByteArray): ByteArray {
            val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, inn, GCMParameterSpec(128, sealed, 0, 12)); updateAAD(aad.toByteArray()) }
            return c.doFinal(sealed, 12, sealed.size - 12)
        }
    }

    companion object {
        private val rnd = SecureRandom()
        fun random() = ByteArray(16).also { rnd.nextBytes(it) }.joinToString("") { "%02x".format(it) }
        private fun b64(b: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(b)
        private fun enc(s: String): String = URLEncoder.encode(s, "UTF-8")
        private fun java.io.InputStream.readNBytesCompat(max: Int): ByteArray {
            val buf = ByteArray(max); var n = 0
            while (n < max) { val r = read(buf, n, max - n); if (r < 0) break; n += r }
            return buf.copyOf(n)
        }
        /** 눈으로 옮겨 적을 때 헷갈리는 글자를 맞춤 (O→0, I·L→1) */
        fun normCode(s: String) = s.uppercase().replace('O', '0').replace('I', '1').replace('L', '1').filter { it in '0'..'9' || it in 'A'..'Z' }

        /** "192.168.0.10:8765" → http://192.168.0.10:8765. 접속 암호가 없으면 사설 IP·.local 만 */
        fun baseUrl(addr: String, secured: Boolean): String? {
            val a = addr.trim().removePrefix("http://").trimEnd('/')
            val uri = runCatching { URI("http://" + if (a.contains(':')) a else "$a:8765") }.getOrNull() ?: return null
            val host = uri.host ?: return null
            if (uri.rawUserInfo != null || !uri.rawPath.isNullOrEmpty() || uri.rawQuery != null) return null
            val ok = secured || host.endsWith(".local") || runCatching {
                val ip = InetAddress.getByName(host)
                ip is Inet4Address && (ip.isSiteLocalAddress || ip.isLinkLocalAddress || ip.isLoopbackAddress ||
                    (ip.address[0].toInt() and 0xff == 100 && (ip.address[1].toInt() and 0xc0) == 64)) // 100.64/10 (통신사 핫스팟)
            }.getOrDefault(false)
            if (!ok) return null
            return "http://$host:${if (uri.port > 0) uri.port else 8765}"
        }
    }
}
