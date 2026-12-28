package design.doop.android

import android.app.*
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.compose.runtime.*
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.*
import org.json.JSONObject

internal fun JSONObject.workingTasks() = objects("activeTasks").filterNot { it.string("agentName").isNullOrBlank() }

internal class FollowBatch private constructor(
    private val tasks: Map<String, Set<String>>,
    val firstCanvas: String,
    val detail: String,
) {
    val count = tasks.values.sumOf { it.size }

    fun remaining(canvases: List<JSONObject>) = from(canvases, tasks)

    companion object {
        fun from(canvases: List<JSONObject>, previous: Map<String, Set<String>>? = null): FollowBatch? {
            val tasks = linkedMapOf<String, Set<String>>()
            val names = mutableListOf<String>()
            for (canvas in canvases) {
                val id = canvas.string("id") ?: continue
                val active = canvas.workingTasks().mapNotNull { it.string("id") }.toSet()
                val tracked = if (previous == null) active else active.intersect(previous[id].orEmpty())
                if (tracked.isEmpty()) continue
                tasks[id] = tracked
                names.add(canvas.optString("name").take(100))
            }
            if (tasks.isEmpty()) return null
            return FollowBatch(tasks, tasks.keys.first(), names.take(3).joinToString(" · "))
        }
    }
}

class AgentFollowService : Service() {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private var polling: Job? = null
    private var run: Request? = null
    private val manager by lazy { getSystemService(NotificationManager::class.java) }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val request = current
        if (request == null || intent?.action == ACTION_STOP) {
            current = null
            stopSelf()
            return START_NOT_STICKY
        }
        if (request === run) return START_NOT_STICKY
        polling?.cancel()
        run = request
        manager.createNotificationChannel(NotificationChannel("agents", "Agent progress", NotificationManager.IMPORTANCE_LOW))
        try {
            val first = notification(request.batch)
            if (Build.VERSION.SDK_INT >= 29)
                startForeground(NOTIFICATION_ID, first, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            else startForeground(NOTIFICATION_ID, first)
        } catch (_: RuntimeException) {
            finishRun(request)
            return START_NOT_STICKY
        }
        request.started = true
        if (request.cancelled) {
            finishRun(request)
            return START_NOT_STICKY
        }
        polling = scope.launch {
            var api: DoopClient? = null
            try {
                api = DoopClient(this@AgentFollowService, request.server)
                var batch = request.batch
                var failures = 0
                while (isActive && current === request) {
                    delay(15_000)
                    if (current !== request || !canNotify(manager)) break
                    val canvases = try {
                        api.list("/api/canvases")
                    } catch (e: java.io.IOException) {
                        if (current !== request || (e is ApiException && e.status < 500) || ++failures > 2) break
                        manager.notify(NOTIFICATION_ID, notification(batch, reconnecting = true))
                        continue
                    }
                    failures = 0
                    if (current !== request) break
                    batch = batch.remaining(canvases) ?: break
                    manager.notify(NOTIFICATION_ID, notification(batch))
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
            } finally {
                api?.close()
                finishRun(request)
            }
        }
        return START_NOT_STICKY
    }

    private fun finishRun(request: Request) {
        if (current !== request) return
        current = null
        stopSelf()
    }

    private fun notification(batch: FollowBatch, reconnecting: Boolean = false): Notification {
        val open = Intent().setClassName(this, "$packageName.FollowedCanvas").putExtra("canvasId", batch.firstCanvas)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pending = PendingIntent.getActivity(this, 0, open, flags)
        val stop = PendingIntent.getService(this, 1, Intent(this, AgentFollowService::class.java).setAction(ACTION_STOP), flags)
        return NotificationCompat.Builder(this, "agents").setSmallIcon(android.R.drawable.ic_popup_sync)
            .setContentTitle(if (reconnecting) "Reconnecting to Doop…" else if (batch.count == 1) "Following 1 task" else "Following ${batch.count} tasks")
            .setContentText(batch.detail).setStyle(NotificationCompat.BigTextStyle().bigText(batch.detail))
            .setContentIntent(pending).setOnlyAlertOnce(true).setOngoing(true).addAction(0, "Stop", stop).build()
    }

    override fun onTimeout(startId: Int, fgsType: Int) { stopSelf() }

    override fun onDestroy() {
        if (current === run) current = null
        scope.cancel()
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    private class Request(val server: ServerAddress, val batch: FollowBatch) {
        var started = false
        var cancelled by mutableStateOf(false)
    }

    companion object {
        private const val NOTIFICATION_ID = 410
        private const val ACTION_STOP = "stop"
        private var current by mutableStateOf<Request?>(null)
        internal val following get() = current?.cancelled == false

        private fun canNotify(manager: NotificationManager) =
            manager.areNotificationsEnabled() &&
                manager.getNotificationChannel("agents")?.importance != NotificationManager.IMPORTANCE_NONE

        internal fun start(context: Context, server: ServerAddress, batch: FollowBatch) {
            if (current != null) return
            val manager = context.getSystemService(NotificationManager::class.java)
            check(canNotify(manager)) {
                "Enable agent notifications in Android settings first."
            }
            current = Request(server, batch)
            try {
                ContextCompat.startForegroundService(context, Intent(context, AgentFollowService::class.java))
            } catch (_: RuntimeException) {
                current = null
                error("Couldn’t start agent notifications. Try again while Doop is open.")
            }
        }

        internal fun stop(context: Context) {
            val request = current ?: return
            // Android requires foreground promotion before a pending start can safely stop.
            if (!request.started) {
                request.cancelled = true
                return
            }
            current = null
            context.stopService(Intent(context, AgentFollowService::class.java))
        }
    }
}
