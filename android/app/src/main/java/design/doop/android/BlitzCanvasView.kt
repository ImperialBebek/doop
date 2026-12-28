package design.doop.android

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.*
import android.view.*
import android.view.animation.DecelerateInterpolator
import androidx.core.animation.doOnEnd
import kotlinx.coroutines.*
import org.json.JSONObject
import kotlin.math.*

class BlitzCanvasView(context:Context):View(context) {
    private val scope=CoroutineScope(SupervisorJob()+Dispatchers.Main.immediate)
    private var model:CanvasModel?=null
    private var frames=emptyList<Frame>()
    private val entries=mutableMapOf<String,Entry>()
    private class Entry(val frame:Frame) {
        var ptr=0L;var bitmap:Bitmap?=null;var region=RectF();var scale=0f;var rendering=false
        var loading=false;var animating=false;var dirty=true;var failed=false;var seen=0L;var lastPaint=0L
    }
    private var requested:Viewport?=null
    private var cameraX=0f;private var cameraY=0f;private var zoom=1f
    private var cameraMotion: ValueAnimator? = null
    private var destinationZoom = 1f
    private val dp=resources.displayMetrics.density
    private var followFit=true
    private var fittedFrameId:String?=null
    var controlsHeight=0
        set(value) {
            if(field==value) return
            field=value
            refit()
        }
    private fun refit() {
        if (followFit && fitted && drag == null && cameraMotion == null)
            fit(frames.find { it.id == fittedFrameId }, animate = false)
    }
    private val contentTop get()=min(44*dp,height*.25f)
    private val contentHeight get()=max(32*dp,height-controlsHeight-contentTop-16*dp)
    private val contentCenterY get() = contentTop + contentHeight / 2f
    private val labelFont=androidx.core.content.res.ResourcesCompat.getFont(context,R.font.inter)
    private val paint=android.text.TextPaint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    private var command=-1;private var page="";private var fitted=false
    private var lastState="";private var dark=false;private var drag:Frame?=null
    private var dragOrigin=PointF();private var dragPosition=PointF();private var down=PointF();private var last=PointF()
    private var guideX:Float?=null;private var guideY:Float?=null
    private var moved=false;private var pinching=false;private var lastPresence=0L
    private var disposed=false
    private val zoomGesture=ScaleGestureDetector(context,object:ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScaleBegin(detector:ScaleGestureDetector):Boolean { cameraMotion?.cancel();pinching=true;followFit=false;drag=null;return true }
        override fun onScale(detector:ScaleGestureDetector):Boolean {
            val wx=(detector.focusX-cameraX)/zoom;val wy=(detector.focusY-cameraY)/zoom
            zoom=(zoom*detector.scaleFactor).coerceIn(.0001f*dp,16f*dp)
            cameraX=detector.focusX-wx*zoom;cameraY=detector.focusY-wy*zoom;invalidate();return true
        }
    })
    private fun selectIfDifferent(frame: Frame) {
        val canvas = model ?: return
        if (canvas.selectedId != frame.id) canvas.select(frame.id)
    }
    private val taps=GestureDetector(context,object:GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e:MotionEvent)=true
        override fun onSingleTapConfirmed(e:MotionEvent):Boolean {
            if(disposed || moved || pinching) return false
            val frame=frameAt(e.x,e.y)
            model?.select(frame?.id)
            if(frame!=null && e.y >= cameraY+frame.y*zoom) pick(frame,e.x,e.y)
            performClick();invalidate();return true
        }
        override fun onDoubleTap(e:MotionEvent):Boolean {
            val frame=frameAt(e.x,e.y)
            if(frame==null) fit(null) else {
                selectIfDifferent(frame)
                val fitScale=fitZoom(frame.layoutWidth,frame.layoutHeight)
                if(abs(zoom-fitScale)<fitScale*.12f) {
                    val wx=(e.x-cameraX)/zoom;val wy=(e.y-cameraY)/zoom
                    followFit = false
                    moveCamera(wx, wy, true, e.x, e.y) { (fitScale * 2.5f).coerceAtMost(16 * dp) }
                } else fit(frame)
            }
            invalidate();return true
        }
    })
    init { isFocusable = true }
    fun sync(value:CanvasModel,isDark:Boolean) {
        model=value;dark=isDark;frames=value.pageFrames.filterNot { it.hidden }
        val gestures = "Design canvas. Pinch to zoom, drag to pan, double tap to fit."
        contentDescription = if (value.hasEditAccess) "$gestures Move frames by their titles." else gestures
        if (!value.canEdit && drag != null) {
            drag = null
            guideX = null
            guideY = null
        }
        if (page != value.activePage || frames.isEmpty()) {
            cameraMotion?.cancel()
            page = value.activePage
            fitted = false
        }
        if (command != value.viewportCommand || !fitted) {
            command = value.viewportCommand
            fit(value.selected, animate = fitted)
        }
        val state=frames.joinToString { "${it.id}:${it.content}:${it.html.hashCode()}:${it.width}:${it.height}" }
        if(lastState!=state) {
            lastState=state
            entries.keys.toList().forEach { id ->
                val f=frames.find { it.id==id };val entry=entries[id]!!
                if(f==null || !f.hasPreview || f.html!=entry.frame.html || f.width!=entry.frame.width || f.height!=entry.frame.height) release(id)
            }
        }
        invalidate()
    }
    private fun fitZoom(w: Float, h: Float) =
        canvasFitScale(w, h, max(100f, width - 72 * dp), contentHeight, dp)

    fun fit(frame: Frame?, animate: Boolean = true) {
        followFit=true;fittedFrameId=frame?.id
        val targets=if(frame!=null) listOf(frame) else frames
        if(targets.isEmpty() || width==0 || height==0) return
        val left = targets.minOf { it.x }
        val top = targets.minOf { it.y }
        val right = targets.maxOf { it.x + it.layoutWidth }
        val bottom = targets.maxOf { it.y + it.layoutHeight }
        moveCamera((left + right) / 2f, (top + bottom) / 2f, animate) {
            fitZoom(right - left, bottom - top)
        }
        fitted = true
    }

    private fun moveCamera(
        worldX: Float,
        worldY: Float,
        animate: Boolean,
        pivotX: Float = width / 2f,
        pivotY: Float = contentCenterY,
        targetZoom: () -> Float,
    ) {
        cameraMotion?.cancel()
        val fromZoom = zoom
        val fromX = (pivotX - cameraX) / fromZoom
        val fromY = (pivotY - cameraY) / fromZoom
        fun update(t: Float) {
            destinationZoom = targetZoom()
            val remaining = 1f - t
            zoom = if (t == 1f) destinationZoom else fromZoom * (destinationZoom / fromZoom).pow(t)
            cameraX = pivotX * remaining + width / 2f * t - (fromX * remaining + worldX * t) * zoom
            cameraY = pivotY * remaining + contentCenterY * t - (fromY * remaining + worldY * t) * zoom
            invalidate()
        }
        if (!animate || !isAttachedToWindow || !ValueAnimator.areAnimatorsEnabled() ||
            (fromZoom == targetZoom() &&
                abs(cameraX + worldX * zoom - width / 2f) < .5f &&
                abs(cameraY + worldY * zoom - contentCenterY) < .5f)) {
            if (animate) lastPresence = 0L
            update(1f)
            return
        }
        val motion = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = 250L
            interpolator = DecelerateInterpolator(1.5f)
            addUpdateListener { update(it.animatedFraction) }
            doOnEnd {
                cameraMotion = null
                lastPresence = 0L
                invalidate()
            }
        }
        cameraMotion = motion
        motion.start()
    }
    override fun onSizeChanged(w:Int,h:Int,oldw:Int,oldh:Int) { if(!fitted) fit(model?.selected, animate = false) else refit() }
    private fun bounds(f:Frame):RectF {
        val x=if(drag?.id==f.id) dragPosition.x else f.x;val y=if(drag?.id==f.id) dragPosition.y else f.y
        return RectF(cameraX+x*zoom,cameraY+y*zoom,cameraX+(x+f.layoutWidth)*zoom,cameraY+(y+f.layoutHeight)*zoom)
    }
    private fun frameAt(x:Float,y:Float)=frames.asReversed().firstOrNull { bounds(it).apply { top-=32*dp }.contains(x,y) }
    private fun drawWebPlaceholder(canvas: Canvas, rect: RectF) {
        paint.color = if (dark) Color.rgb(42, 43, 46) else Color.rgb(221, 223, 227)
        canvas.drawRect(rect, paint)
        val visible = RectF(rect)
        if (!visible.intersect(0f, 0f, width.toFloat(), height.toFloat())) return
        val label = "Preview on the web"
        paint.typeface = labelFont
        paint.textSize = 12 * dp
        val labelWidth = paint.measureText(label)
        val vertical = visible.width() < labelWidth + 16 * dp
        val space = if (vertical) visible.height() else visible.width()
        val thickness = if (vertical) visible.width() else visible.height()
        if (space < labelWidth + 16 * dp || thickness < 16 * dp) return
        paint.color = if (dark) Color.LTGRAY else Color.DKGRAY
        canvas.save()
        canvas.translate(visible.centerX(), visible.centerY())
        if (vertical) canvas.rotate(-90f)
        canvas.drawText(label, -labelWidth / 2, -(paint.ascent() + paint.descent()) / 2, paint)
        canvas.restore()
    }
    override fun onDraw(canvas:Canvas) {
        super.onDraw(canvas)
        canvas.drawColor(if(dark) Color.rgb(12,13,15) else Color.rgb(240,241,243))
        val now=android.os.SystemClock.uptimeMillis()
        var animations=0
        for(f in frames) {
            val rect=bounds(f)
            if(rect.right<0 || rect.left>width || rect.bottom<0 || rect.top>height) continue
            val e=if(f.canPreview) entries.getOrPut(f.id) { Entry(f) } else null
            e?.seen=now
            paint.style=Paint.Style.FILL
            if (e == null) drawWebPlaceholder(canvas, rect)
            else { paint.color=Color.WHITE;canvas.drawRect(rect,paint) }
            e?.bitmap?.let {
                val dest=RectF(rect.left+e.region.left*zoom,rect.top+e.region.top*zoom,rect.left+e.region.right*zoom,rect.top+e.region.bottom*zoom)
                canvas.drawBitmap(it,null,dest,paint)
            }
            if(e!=null && (e.failed || f.content==FrameContent.Failed)) {
                paint.color=if(dark) Color.LTGRAY else Color.GRAY;paint.textSize=12*dp
                if(rect.width()>110*dp) canvas.drawText("Preview unavailable",rect.left+12*dp,max(rect.top+24*dp,24*dp),paint)
            }
            val worker=model?.streams?.get(f.id) ?: model?.presences?.firstOrNull { it.optString("kind")=="agent" && it.optString("activeFrameId")==f.id }
            paint.color=if(model?.selectedId==f.id) Color.rgb(1,119,211) else if(worker!=null) color(worker.optString("color")) else if(dark) Color.DKGRAY else Color.LTGRAY
            paint.style=Paint.Style.STROKE;paint.strokeWidth=if(model?.selectedId==f.id) 2*dp else dp;canvas.drawRect(rect,paint);paint.style=Paint.Style.FILL
            paint.color=if(dark) Color.LTGRAY else Color.DKGRAY;paint.textSize=12*dp;paint.typeface=labelFont
            val label=(if(f.locked) "🔒 " else "")+f.name
            val title=android.text.TextUtils.ellipsize(label,paint,rect.width(),android.text.TextUtils.TruncateAt.END)
            canvas.drawText(title,0,title.length,rect.left,rect.top-9*dp,paint)
            worker?.let {
                paint.color=color(it.optString("color"));paint.textSize=10*dp
                val text=it.optString("name","Agent")+if(model?.streams?.containsKey(f.id)==true) " is designing…" else " is editing"
                canvas.drawText(text,rect.left,rect.top-25*dp,paint)
            }
            if(e==null) continue
            val region=RectF(max(0f,(-rect.left)/zoom-40),max(0f,(-rect.top)/zoom-40),min(f.width,(width-rect.left)/zoom+40),min(f.height,(height-rect.top)/zoom+40))
            if (cameraMotion != null) {
                if (followFit && f.hasPreview && (fittedFrameId == null || fittedFrameId == f.id) &&
                    !e.rendering && !e.failed && !e.region.contains(region)) {
                    region.set(0f, 0f, f.width, f.height)
                    render(e, region, destinationZoom.coerceAtMost(8f), false)
                }
                continue
            }
            val animate=e.animating && drag==null && !pinching && rect.width()>100*dp && animations++<2
            if(f.hasPreview && !e.rendering && !e.failed && region.width()>0 && region.height()>0 &&
                (e.dirty || abs(e.scale-zoom.coerceAtMost(8f))>zoom*.15f || !e.region.contains(region) || (e.loading && now-e.lastPaint>180) || (animate && now-e.lastPaint>45))) render(e,region,zoom.coerceAtMost(8f),animate)
            if(!e.failed && (e.loading || animate)) postInvalidateDelayed(if(animate) 50 else 200)
        }
        model?.element?.let { e -> frames.find { it.id==e.frameId && it.html==e.html }?.let { f ->
            val r=bounds(f);paint.color=Color.rgb(1,119,211);paint.style=Paint.Style.STROKE;paint.strokeWidth=2*dp
            canvas.drawRect(r.left+e.x*zoom,r.top+e.y*zoom,r.left+(e.x+e.width)*zoom,r.top+(e.y+e.height)*zoom,paint);paint.style=Paint.Style.FILL
        } }
        paint.color=Color.rgb(1,119,211);paint.strokeWidth=dp
        guideX?.let { canvas.drawLine(cameraX+it*zoom,0f,cameraX+it*zoom,height.toFloat(),paint) }
        guideY?.let { canvas.drawLine(0f,cameraY+it*zoom,width.toFloat(),cameraY+it*zoom,paint) }
        model?.presences?.filter { it.optJSONObject("viewport")?.string("pageId").let { p -> p==null || p==page } }?.forEach { p -> p.optJSONObject("cursor")?.let { c ->
            val x=cameraX+c.optDouble("x").toFloat()*zoom;val y=cameraY+c.optDouble("y").toFloat()*zoom
            paint.color=color(p.optString("color"));canvas.drawCircle(x,y,4*dp,paint);paint.textSize=11*dp
            canvas.drawText(p.optString("name"),x+7*dp,y-7*dp,paint)
        } }
        entries.filterValues { now-it.seen>3000 && !it.rendering }.keys.toList().forEach(::release)
        val current=Viewport(page,-cameraX/zoom,-cameraY/zoom,width/zoom,height/zoom)
        if (requested!=current) {
            requested=current
            post { if(requested==current) model?.showViewport(current) }
        }
        if(now-lastPresence>150) {lastPresence=now;model?.presence(-cameraX/zoom,-cameraY/zoom,zoom,width/zoom,height/zoom)}
    }
    private fun render(e:Entry,region:RectF,density:Float,animate:Boolean) {
        val base=model?.client?.server?.origin ?: return
        e.rendering=true
        scope.launch {
            try {
                val rendered=withContext(BlitzNative.dispatcher) {
                    if(e.ptr==0L) e.ptr=BlitzNative.create(e.frame.html.toByteArray(),base.toByteArray(),e.frame.width.toInt(),e.frame.height.toInt())
                    check(e.ptr!=0L) { "Could not create the design renderer." }
                    val bitmap=BlitzNative.paint(e.ptr,region,density,android.os.SystemClock.uptimeMillis()/1000.0,if(animate) 550000f else 2000000f)
                    Triple(bitmap,BlitzNative.loading(e.ptr),BlitzNative.animating(e.ptr))
                }
                if(entries[e.frame.id]===e && !disposed) {
                    e.bitmap=rendered.first;e.region=RectF(region);e.scale=density;e.loading=rendered.second;e.animating=rendered.third;e.dirty=false;e.lastPaint=android.os.SystemClock.uptimeMillis()
                }
            } catch(ex:CancellationException) { throw ex } catch(ex:Exception) {
                if(disposed || entries[e.frame.id]!==e) return@launch
                e.failed=true;e.dirty=false
                model?.previewError="A frame preview couldn’t be drawn."
                android.util.Log.w("DoopRenderer","Preview failed at ${region.width()} × ${region.height()}, scale $density",ex)
            }
            finally { e.rendering=false;invalidate() }
        }
    }
    fun retryPreviews() {
        entries.values.forEach { it.failed=false;it.dirty=true };model?.previewError=null;model?.retryViews();invalidate()
    }
    private fun pick(frame:Frame,x:Float,y:Float) {
        if(!frame.editableDocument) return
        val e=entries[frame.id] ?: return;val rect=bounds(frame)
        val px=(x-rect.left)/zoom;val py=(y-rect.top)/zoom
        scope.launch {
            val info=withContext(BlitzNative.dispatcher) { if(e.ptr==0L) null else BlitzNative.pick(e.ptr,px,py,null)?.let { JSONObject(it.toString(Charsets.UTF_8)) } }
            if(info!=null && entries[frame.id]===e && model?.selectedId==frame.id &&
                model?.selected?.let { it.canPreview && it.html==frame.html }==true) {
                model?.element=runCatching { ElementSelection.parse(frame,info) }.getOrNull();invalidate()
            }
        }
    }
    private fun release(id:String) {
        val entry=entries.remove(id) ?: return
        // Queue destruction after any outstanding render, even after the View scope closes.
        CoroutineScope(BlitzNative.dispatcher).launch { if(entry.ptr!=0L) {BlitzNative.destroy(entry.ptr);entry.ptr=0};entry.bitmap=null }
    }
    override fun onDetachedFromWindow() {
        cameraMotion?.cancel()
        super.onDetachedFromWindow()
    }
    fun dispose() { disposed=true;cameraMotion?.cancel();entries.keys.toList().forEach(::release);scope.cancel() }
    override fun performClick():Boolean { super.performClick();return true }
    override fun onTouchEvent(event:MotionEvent):Boolean {
        parent.requestDisallowInterceptTouchEvent(true)
        if (cameraMotion != null && (event.actionMasked == MotionEvent.ACTION_DOWN ||
                event.actionMasked == MotionEvent.ACTION_POINTER_DOWN)) {
            followFit = false
            cameraMotion?.cancel()
        }
        zoomGesture.onTouchEvent(event);taps.onTouchEvent(event)
        when(event.actionMasked) {
            MotionEvent.ACTION_DOWN->{
                down=PointF(event.x,event.y);last=PointF(event.x,event.y);moved=false;pinching=false
                val frame=frameAt(event.x,event.y)
                drag=frame?.takeIf { model?.canEdit==true && !it.locked && event.y<bounds(it).top }
                drag?.let { dragOrigin=PointF(it.x,it.y);dragPosition=PointF(it.x,it.y);selectIfDifferent(it) }
            }
            MotionEvent.ACTION_MOVE->if(!zoomGesture.isInProgress && !pinching) {
                if(hypot(event.x-down.x,event.y-down.y)>ViewConfiguration.get(context).scaledTouchSlop) moved=true
                if(moved) {
                    cameraMotion?.cancel()
                    followFit=false
                    val f=drag
                    if(f!=null) {
                        val snap=snapFrame(f,dragOrigin.x+(event.x-down.x)/zoom,dragOrigin.y+(event.y-down.y)/zoom,frames,zoom/dp)
                        dragPosition=PointF(snap.x,snap.y);guideX=snap.guideX;guideY=snap.guideY
                    } else {cameraX+=event.x-last.x;cameraY+=event.y-last.y}
                }
                last=PointF(event.x,event.y);invalidate()
            }
            MotionEvent.ACTION_UP,MotionEvent.ACTION_CANCEL->{
                if(event.actionMasked==MotionEvent.ACTION_UP && moved) drag?.let { model?.moveFrame(it,dragPosition.x,dragPosition.y) }
                drag=null;guideX=null;guideY=null;postInvalidateDelayed(100)
            }
        }
        return true
    }
    private fun color(s:String)=runCatching { Color.parseColor(s) }.getOrDefault(Color.rgb(1,119,211))
}
