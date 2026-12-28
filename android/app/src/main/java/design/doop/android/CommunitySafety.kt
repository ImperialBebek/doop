package design.doop.android

import android.net.Uri
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

internal data class Collaborator(val id: String, val name: String) {
    companion object {
        fun parse(person: JSONObject) =
            Collaborator(person.getString("id"), person.string("name") ?: "Collaborator")
    }
}

internal data class CommunitySafety(
    val termsVersion: String,
    val termsAccepted: Boolean,
    val blockedUsers: List<Collaborator>,
) {
    val needsServerUpdate get() = termsVersion.isEmpty()
    val canAccept get() = termsVersion == "1"
    val blockedIds: Set<String> = blockedUsers.mapTo(mutableSetOf()) { it.id }

    companion object {
        fun parse(response: JSONObject): CommunitySafety {
            val users = response.getJSONArray("blockedUsers")
            return CommunitySafety(
                (response.get("termsVersion") as String).also { require(it.isNotBlank()) },
                response.get("termsAccepted") as Boolean,
                List(users.length()) { i -> Collaborator.parse(users.getJSONObject(i)) },
            )
        }
    }
}

internal suspend fun DoopClient.loadSafety(): CommunitySafety {
    val response = try {
        data("/api/safety")
    } catch (e: ApiException) {
        if (e.status != 404) throw e
        null
    }
    if (response == null || response.trimStart().startsWith("<!doctype html", ignoreCase = true))
        return CommunitySafety("", false, emptyList())
    return withContext(Dispatchers.Default) { CommunitySafety.parse(JSONObject(response)) }
}

internal suspend fun DoopClient.acceptGuidelines(safety: CommunitySafety): CommunitySafety {
    check(safety.canAccept)
    val response = json("/api/safety/terms", "POST", obj("version" to safety.termsVersion))
    return CommunitySafety.parse(response).also {
        check(it.termsAccepted && it.termsVersion == safety.termsVersion) {
            "The guidelines changed. Review them again before continuing."
        }
    }
}

internal suspend fun DoopClient.updateBlock(canvasId: String?, userId: String, block: Boolean) {
    val result = if (block) {
        json("/api/safety/blocks", "POST", obj("canvasId" to checkNotNull(canvasId), "userId" to userId))
    } else {
        json("/api/safety/blocks/${Uri.encode(userId)}", "DELETE")
    }
    check(result.optBoolean("ok")) { "Couldn’t update blocked people. Try again." }
}
