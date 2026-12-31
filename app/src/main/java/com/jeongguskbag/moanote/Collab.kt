package com.jeongguskbag.moanote

import android.content.Context
import com.google.android.gms.nearby.Nearby
import com.google.android.gms.nearby.connection.AdvertisingOptions
import com.google.android.gms.nearby.connection.ConnectionInfo
import com.google.android.gms.nearby.connection.ConnectionLifecycleCallback
import com.google.android.gms.nearby.connection.ConnectionResolution
import com.google.android.gms.nearby.connection.ConnectionsClient
import com.google.android.gms.nearby.connection.ConnectionsStatusCodes
import com.google.android.gms.nearby.connection.DiscoveredEndpointInfo
import com.google.android.gms.nearby.connection.DiscoveryOptions
import com.google.android.gms.nearby.connection.EndpointDiscoveryCallback
import com.google.android.gms.nearby.connection.Payload
import com.google.android.gms.nearby.connection.PayloadCallback
import com.google.android.gms.nearby.connection.PayloadTransferUpdate
import com.google.android.gms.nearby.connection.Strategy
import com.google.android.gms.common.api.ApiException
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetAddress
import java.net.URI
import java.net.URL
import java.net.URLEncoder
import java.nio.ByteBuffer
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

/**
 * 현장에서 함께 쓰기 — 노트 내용(JSON 글자)을 다른 휴대폰과 주고받는 통로. 내용을 해석하는 건 웹(app.js)이 함.
 *
 * 📡 근처 연결 (Google Nearby Connections, P2P_STAR): 인터넷·서버 없이 블루투스·와이파이 직접 연결.
 *    방을 연 휴대폰(가운데)이 손님끼리의 메시지도 전달. 방 번호가 맞아 웹이 들여보낸(admit) 손님에게만 전달함.
 * 💻 PC 서버 (moanote-server): 같은 와이파이 안의 PC. 사설 IP(공유기 안) 주소만 허용 → 인터넷 밖으로는 안 나감.
 *
 * 받은 메시지는 inbox 에 넣고 웹에 번호만 알림 → 웹이 /__collab__/번호 로 가져감 (큰 쪽 그림도 문자열 변환 없이)
 */
class Collab(private val context: Context, private val emit: (type: String, json: String) -> Unit) {
    val inbox = ConcurrentHashMap<String, ByteArray>()
    private val seq = AtomicLong(1)
    private val net = Executors.newSingleThreadExecutor()
    private val sender = Executors.newSingleThreadExecutor()

    private var mode = ""                 // "host" | "find" | "guest" | "lan"
    private val client: ConnectionsClient by lazy { Nearby.getConnectionsClient(context) }
    private val names = LinkedHashMap<String, String>()   // 연결된 상대 endpointId → 이름
    private val admitted = HashSet<String>()             // 방 번호가 맞아 들어온 손님 (host)
    private var hostEp: String? = null                   // 손님이 붙은 방 (guest)
    private var myName = ""

    // ---------- 공통 ----------
    private fun state(s: String, msg: String = "") = emit("state", JSONObject().put("state", s).put("msg", msg).toString())
    private fun deliver(from: String, bytes: ByteArray) {
        val id = seq.getAndIncrement().toString()
        inbox[id] = bytes
        if (inbox.size > 2000) inbox.keys.sortedBy { it.toLongOrNull() ?: 0 }.take(500).forEach { inbox.remove(it) } // 웹이 안 가져간 것 정리
        emit("msg", JSONObject().put("id", id).put("from", from).toString())
    }
    fun take(id: String): ByteArray = inbox.remove(id) ?: ByteArray(0)

    fun stop() {
        when (mode) {
            "host", "find", "guest" -> runCatching { client.stopAdvertising(); client.stopDiscovery(); client.stopAllEndpoints() }
            "lan" -> stopLan()
        }
        mode = ""; names.clear(); admitted.clear(); hostEp = null; partial.clear()
    }

    fun send(to: String, json: String) {
        val body = json.toByteArray(Charsets.UTF_8)
        when (mode) {
            "host" -> {
                val targets = if (to.isEmpty()) admitted.toList() else listOf(to)
                sendNearby(targets, "", "host", body)
            }
            "guest" -> hostEp?.let { sendNearby(listOf(it), to, "", body) }
            "lan" -> lanSend(to, body)
        }
    }

    // ---------- 📡 근처 연결 ----------
    private val serviceId = "com.jeongguskbag.moanote.collab"

    /** 메시지 = [받는이 \u0000 보낸이 \u0000 본문], 30KB 조각으로 나눠 보냄: [번호 8][순서 4][전체 4][조각] */
    private val msgNo = AtomicLong(System.nanoTime())
    private fun sendNearby(eps: List<String>, to: String, from: String, body: ByteArray) {
        if (eps.isEmpty()) return
        val head = "$to\u0000$from\u0000".toByteArray(Charsets.UTF_8)
        val all = head + body
        val chunk = 30_000
        val total = (all.size + chunk - 1) / chunk
        val no = msgNo.incrementAndGet()
        sender.execute {
            for (i in 0 until total) {
                val part = all.copyOfRange(i * chunk, minOf(all.size, (i + 1) * chunk))
                val frame = ByteBuffer.allocate(16 + part.size).putLong(no).putInt(i).putInt(total).put(part).array()
                client.sendPayload(eps, Payload.fromBytes(frame))
            }
        }
    }
    private class Partial(val total: Int) { val parts = arrayOfNulls<ByteArray>(total); var got = 0 }
    private val partial = ConcurrentHashMap<String, Partial>()

    private val payloads = object : PayloadCallback() {
        override fun onPayloadReceived(ep: String, payload: Payload) {
            val b = payload.asBytes() ?: return
            if (b.size < 16) return
            val bb = ByteBuffer.wrap(b)
            val no = bb.long; val idx = bb.int; val total = bb.int
            if (total <= 0 || total > 20_000 || idx !in 0 until total) return
            val key = "$ep/$no"
            val p = partial.getOrPut(key) { Partial(total) }
            if (p.parts[idx] == null) { p.parts[idx] = b.copyOfRange(16, b.size); p.got++ }
            if (p.got < p.total) return
            partial.remove(key)
            val out = ByteArrayOutputStream(); p.parts.forEach { out.write(it!!) }
            route(ep, out.toByteArray())
        }
        override fun onPayloadTransferUpdate(ep: String, update: PayloadTransferUpdate) {}
    }

    private fun route(ep: String, all: ByteArray) {
        val z1 = all.indexOf(0.toByte()); if (z1 < 0) return
        val z2 = (z1 + 1 until all.size).firstOrNull { all[it] == 0.toByte() } ?: return
        val to = String(all, 0, z1, Charsets.UTF_8)
        val origFrom = String(all, z1 + 1, z2 - z1 - 1, Charsets.UTF_8)
        val body = all.copyOfRange(z2 + 1, all.size)
        if (mode == "host") {
            // 손님이 보낸 것: 방(나)에게 전하고, 들어온 손님이면 다른 손님에게도 전달
            val ok = ep in admitted
            if (to.isEmpty() || to == "host") deliver(ep, body)
            if (!ok) return
            val fwd = if (to.isEmpty()) admitted.filter { it != ep } else if (to != "host" && to in admitted) listOf(to) else emptyList()
            if (fwd.isNotEmpty()) sendNearby(fwd, to, ep, body)
        } else if (mode == "guest") {
            deliver(origFrom.ifEmpty { "host" }, body)
        }
    }

    private fun peersHost() {
        val list = JSONArray().put(JSONObject().put("id", "host").put("name", "$myName (방)"))
        admitted.forEach { list.put(JSONObject().put("id", it).put("name", names[it] ?: "?")) }
        emit("peers", JSONObject().put("self", "host").put("hub", "host").put("list", list).toString())
    }

    private val lifecycle = object : ConnectionLifecycleCallback() {
        override fun onConnectionInitiated(ep: String, info: ConnectionInfo) {
            if (mode == "host" && names.size >= 3) { client.rejectConnection(ep); return } // 방 하나에 4명까지 (나 + 3명)
            names[ep] = info.endpointName
            client.acceptConnection(ep, payloads)
        }
        override fun onConnectionResult(ep: String, res: ConnectionResolution) {
            if (res.status.statusCode != ConnectionsStatusCodes.STATUS_OK) {
                names.remove(ep)
                if (mode == "guest") { state("error", "방에 연결하지 못했어요 (${res.status.statusCode}). 다시 찾아 보세요"); stop() }
                return
            }
            if (mode == "guest") {
                hostEp = ep
                runCatching { client.stopDiscovery() }
                state("connected")
                emit("peers", JSONObject().put("self", "me").put("hub", "host")
                    .put("list", JSONArray().put(JSONObject().put("id", "host").put("name", names[ep] ?: "방"))
                        .put(JSONObject().put("id", "me").put("name", myName))).toString())
            }
        }
        override fun onDisconnected(ep: String) {
            names.remove(ep); admitted.remove(ep)
            if (mode == "host") peersHost()
            else if (mode == "guest" && ep == hostEp) { state("closed", "방을 연 휴대폰과 연결이 끊겼어요"); stop() }
        }
    }

    private fun nearbyError(e: Exception, what: String) {
        val code = (e as? ApiException)?.statusCode
        val msg = when (code) {
            ConnectionsStatusCodes.STATUS_ALREADY_ADVERTISING, ConnectionsStatusCodes.STATUS_ALREADY_DISCOVERING -> null
            ConnectionsStatusCodes.MISSING_PERMISSION_ACCESS_COARSE_LOCATION -> "위치 권한이 필요해요 (근처 기기를 찾는 데만 씀)"
            ConnectionsStatusCodes.MISSING_PERMISSION_BLUETOOTH -> "블루투스 권한이 필요해요"
            ConnectionsStatusCodes.STATUS_BLUETOOTH_ERROR -> "블루투스를 켜 주세요"
            else -> "$what 못 했어요: ${e.message ?: code}. 블루투스·와이파이·위치를 켜고 다시 해 보세요"
        }
        if (msg != null) { state("error", msg); stop() }
    }

    fun nearbyHost(name: String, label: String) {
        stop(); mode = "host"; myName = name
        client.startAdvertising(label, serviceId, lifecycle, AdvertisingOptions.Builder().setStrategy(Strategy.P2P_STAR).build())
            .addOnSuccessListener { state("advertising"); peersHost() }
            .addOnFailureListener { nearbyError(it, "방을 열지") }
    }
    fun admit(ep: String) { if (mode == "host" && ep in names) { admitted += ep; peersHost() } }
    fun kick(ep: String) { if (mode == "host") { admitted.remove(ep); runCatching { client.disconnectFromEndpoint(ep) }; names.remove(ep) } }

    private val found = LinkedHashMap<String, String>()
    private fun emitFound() {
        val list = JSONArray(); found.forEach { (id, n) -> list.put(JSONObject().put("id", id).put("name", n)) }
        emit("found", JSONObject().put("list", list).toString())
    }
    fun nearbyFind(name: String) {
        stop(); mode = "find"; myName = name; found.clear()
        client.startDiscovery(serviceId, object : EndpointDiscoveryCallback() {
            override fun onEndpointFound(ep: String, info: DiscoveredEndpointInfo) { if (info.serviceId == serviceId) { found[ep] = info.endpointName; emitFound() } }
            override fun onEndpointLost(ep: String) { found.remove(ep); emitFound() }
        }, DiscoveryOptions.Builder().setStrategy(Strategy.P2P_STAR).build())
            .addOnSuccessListener { state("discovering"); emitFound() }
            .addOnFailureListener { nearbyError(it, "근처 방을 찾지") }
    }
    fun nearbyJoin(ep: String, name: String) {
        mode = "guest"; myName = name
        client.requestConnection(name, ep, lifecycle)
            .addOnFailureListener { nearbyError(it, "방에 들어가지") }
    }

    // ---------- 💻 PC 서버 (같은 와이파이) ----------
    @Volatile private var lanConn: HttpURLConnection? = null
    @Volatile private var lanBase = ""
    @Volatile private var lanSelf = ""
    @Volatile private var lanOn = false

    /** "192.168.0.10:8765" → http://192.168.0.10:8765 (사설 IP·.local 만) */
    private fun lanUrl(addr: String): String? {
        val a = addr.trim().removePrefix("http://").trimEnd('/')
        val uri = runCatching { URI("http://" + if (a.contains(':')) a else "$a:8765") }.getOrNull() ?: return null
        val host = uri.host ?: return null
        val ok = if (host.endsWith(".local")) true else runCatching {
            val ip = InetAddress.getByName(host)
            ip is Inet4Address && (ip.isSiteLocalAddress || ip.isLinkLocalAddress || ip.isLoopbackAddress ||
                (ip.address[0].toInt() and 0xff == 100 && (ip.address[1].toInt() and 0xc0) == 64)) // 100.64/10 (통신사 핫스팟)
        }.getOrDefault(false)
        if (!ok) return null
        return "http://$host:${if (uri.port > 0) uri.port else 8765}"
    }

    fun lan(addr: String, room: String, name: String) {
        stop(); mode = "lan"; myName = name
        val base = lanUrl(addr)
        if (base == null) { state("error", "PC 서버 주소는 같은 와이파이 안의 주소(192.168.x.x, 10.x.x.x 등)만 쓸 수 있어요"); mode = ""; return }
        if (!room.matches(Regex("^[0-9]{6}$"))) { state("error", "방 번호는 숫자 6자리예요"); mode = ""; return }
        lanBase = "$base/r/$room"; lanOn = true; lanSelf = ""
        net.execute {
            try {
                val c = (URL("$lanBase/events?name=" + URLEncoder.encode(name, "UTF-8")).openConnection() as HttpURLConnection).apply {
                    connectTimeout = 6000; readTimeout = 60_000
                    setRequestProperty("Accept", "text/event-stream")
                }
                lanConn = c
                if (c.responseCode == 409) throw IllegalStateException("방이 가득 찼어요 (최대 4명)")
                if (c.responseCode != 200) throw IllegalStateException("서버 응답 ${c.responseCode}")
                BufferedReader(InputStreamReader(c.inputStream, Charsets.UTF_8), 1 shl 16).use { r ->
                    while (lanOn) {
                        val line = r.readLine() ?: break
                        if (!line.startsWith("data: ")) continue
                        val o = JSONObject(line.substring(6))
                        when (o.optString("sys")) {
                            "hello" -> { lanSelf = o.getString("id"); state("connected") }
                            "members" -> emit("peers", JSONObject().put("self", lanSelf).put("hub", o.optString("hub")).put("list", o.optJSONArray("list") ?: JSONArray()).toString())
                            else -> deliver(o.optString("from"), o.optString("msg").toByteArray(Charsets.UTF_8))
                        }
                    }
                }
                if (lanOn) { lanOn = false; mode = ""; state("closed", "PC 서버와 연결이 끊겼어요") }
            } catch (e: Exception) {
                if (lanOn) {
                    lanOn = false; mode = ""
                    state("error", "PC 서버에 연결하지 못했어요: ${e.message ?: e.javaClass.simpleName}. PC 와 같은 와이파이인지, 서버가 켜져 있는지, 주소가 맞는지 확인해 주세요")
                }
            }
        }
    }
    private fun lanSend(to: String, body: ByteArray) {
        val base = lanBase; val self = lanSelf
        if (!lanOn || self.isEmpty()) return
        sender.execute {
            runCatching {
                val q = "id=$self" + if (to.isNotEmpty()) "&to=" + URLEncoder.encode(to, "UTF-8") else ""
                val c = (URL("$base/send?$q").openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"; doOutput = true; connectTimeout = 6000; readTimeout = 60_000
                    setFixedLengthStreamingMode(body.size)
                    setRequestProperty("Content-Type", "application/json; charset=utf-8")
                }
                c.outputStream.use { it.write(body) }
                c.responseCode; c.disconnect()
            }
        }
    }
    private fun stopLan() {
        lanOn = false
        val c = lanConn; lanConn = null
        net.execute { runCatching { c?.disconnect() } }
    }

    fun shutdown() { stop(); net.shutdownNow(); sender.shutdownNow() }
}
