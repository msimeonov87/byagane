package bg.backyardultra.misho

import android.Manifest
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService

/** Бутон в бързите настройки (падащото меню горе): Старт / Стоп. */
class ToggleTile : TileService() {
    override fun onStartListening() { paint() }

    override fun onClick() {
        if (TrackService.running) { TrackService.stop(this); qsTile?.state = Tile.STATE_INACTIVE; qsTile?.updateTile(); return }
        val ok = Store.id(this).isNotEmpty() && checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        if (!ok) { openApp(); return }
        try { TrackService.start(this); qsTile?.state = Tile.STATE_ACTIVE; qsTile?.updateTile() } catch (e: Exception) { openApp() }
    }

    private fun openApp() {
        val i = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (Build.VERSION.SDK_INT >= 34) startActivityAndCollapse(PendingIntent.getActivity(this, 5, i, PendingIntent.FLAG_IMMUTABLE))
        else @Suppress("DEPRECATION") startActivityAndCollapse(i)
    }

    private fun paint() {
        val t = qsTile ?: return
        t.state = if (TrackService.running) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        t.label = "Мишо на живо"
        if (Build.VERSION.SDK_INT >= 29) t.subtitle = if (TrackService.running) "включено" else "спряно"
        t.updateTile()
    }
}
