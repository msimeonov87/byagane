package bg.backyardultra.misho

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** След рестарт на телефона – ако проследяването е било включено, тръгва отново само. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, i: Intent) {
        if (i.action != Intent.ACTION_BOOT_COMPLETED && i.action != "android.intent.action.QUICKBOOT_POWERON") return
        if (!Store.prefs(c).getBoolean("on", false)) return
        Store.log(c, "телефонът се рестартира – пускам проследяването отново")
        try { TrackService.start(c) } catch (e: Exception) { Store.log(c, "не успях да тръгна след рестарт: ${e.message}") }
    }
}
