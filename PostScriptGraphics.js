/**
 * ============================================================================
 * PostScript Graphics Engine (GState, CTM, Path, BaseGraphicsDevice, NullDevice)
 * Совместимо с PostScriptCore-v3.js (сохраняет sourceLoc для каждой операции)
 * ============================================================================
 */

// Если PSError и PSObject не в глобальной области видимости (например, в Node.js),
// раскомментируйте импорт ниже:
// const { PSError, PSObject } = require('./PostScriptCore-v3.js');

/**
 * Аффинная матрица 2D в формате PostScript: [a, b, c, d, tx, ty]
 * x' = a*x + c*y + tx
 * y' = b*x + d*y + ty
 */
class PSMatrix {
    constructor(a = 1, b = 0, c = 0, d = 1, tx = 0, ty = 0) {
        this.a = a;
        this.b = b;
        this.c = c;
        this.d = d;
        this.tx = tx;
        this.ty = ty;
    }

    static identity() {
        return new PSMatrix(1, 0, 0, 1, 0, 0);
    }

    static fromArray(arr) {
        if (!Array.isArray(arr) || arr.length !== 6) {
            throw new PSError('rangecheck', 'matrix', 'Matrix must have 6 elements');
        }
        return new PSMatrix(arr[0], arr[1], arr[2], arr[3], arr[4], arr[5]);
    }

    toArray() {
        return [this.a, this.b, this.c, this.d, this.tx, this.ty];
    }

    clone() {
        return new PSMatrix(this.a, this.b, this.c, this.d, this.tx, this.ty);
    }

    /**
     * Умножение матриц: this * other (в нотации PostScript: concat)
     */
    multiply(other) {
        return new PSMatrix(
            this.a * other.a + this.b * other.c,
            this.a * other.b + this.b * other.d,
            this.c * other.a + this.d * other.c,
            this.c * other.b + this.d * other.d,
            this.tx * other.a + this.ty * other.c + other.tx,
            this.tx * other.b + this.ty * other.d + other.ty
        );
    }

    /**
     * Преобразование точки (x, y) -> { x, y }
     */
    transformPoint(x, y) {
        return {
            x: this.a * x + this.c * y + this.tx,
            y: this.b * x + this.d * y + this.ty
        };
    }

    /**
     * Преобразование вектора смещения (dx, dy) без учета трансляции (tx, ty)
     */
    transformDistance(dx, dy) {
        return {
            dx: this.a * dx + this.c * dy,
            dy: this.b * dx + this.d * dy
        };
    }

    /**
     * Обратная матрица (invertmatrix)
     */
    invert() {
        const det = this.a * this.d - this.b * this.c;
        if (Math.abs(det) < 1e-12) {
            throw new PSError('undefinedresult', 'invertmatrix', 'Singular matrix');
        }
        const invDet = 1.0 / det;
        return new PSMatrix(
            this.d * invDet,
            -this.b * invDet,
            -this.c * invDet,
            this.a * invDet,
            (this.c * this.ty - this.d * this.tx) * invDet,
            (this.b * this.tx - this.a * this.ty) * invDet
        );
    }
}

/**
 * Внутреннее представление векторного контура (Path) в координатах устройства (Device Space).
 * Каждый сегмент хранит sourceLoc команды, которая его породила.
 */
class PSPath {
    constructor() {
        this.segments = [];      // { type: 'moveto'|'lineto'|'curveto'|'closepath', ..., sourceLoc }
        this.currentPoint = null; // { x, y } в координатах устройства (Device Space)
        this.subpathStart = null; // { x, y } начало текущего подконтура для closepath
    }

    clone() {
        const copy = new PSPath();
        copy.segments = this.segments.map(seg => ({ ...seg }));
        copy.currentPoint = this.currentPoint ? { ...this.currentPoint } : null;
        copy.subpathStart = this.subpathStart ? { ...this.subpathStart } : null;
        return copy;
    }

    isEmpty() {
        return this.segments.length === 0;
    }

    moveTo(x, y, sourceLoc = null) {
        const pt = { x, y };
        this.segments.push({ type: 'moveto', x, y, sourceLoc });
        this.currentPoint = pt;
        this.subpathStart = { ...pt };
    }

    lineTo(x, y, sourceLoc = null) {
        if (!this.currentPoint) {
            throw new PSError('nocurrentpoint', 'lineto');
        }
        this.segments.push({ type: 'lineto', x, y, sourceLoc });
        this.currentPoint = { x, y };
    }

    curveTo(x1, y1, x2, y2, x3, y3, sourceLoc = null) {
        if (!this.currentPoint) {
            throw new PSError('nocurrentpoint', 'curveto');
        }
        this.segments.push({ type: 'curveto', x1, y1, x2, y2, x3, y3, sourceLoc });
        this.currentPoint = { x: x3, y: y3 };
    }

    closePath(sourceLoc = null) {
        if (!this.currentPoint || !this.subpathStart) return; // В PostScript closepath на пустом контуре — no-op
        this.segments.push({ type: 'closepath', sourceLoc });
        this.currentPoint = { ...this.subpathStart };
    }
}

/**
 * Состояние графического контекста (Graphics State / GState).
 * Полностью изолировано и поддерживает глубокое клонирование для gsave / grestore.
 */
class PSGState {
    constructor(defaultMatrix = null) {
        this.ctm = defaultMatrix ? defaultMatrix.clone() : PSMatrix.identity();
        this.path = new PSPath();
        this.clipPath = null; // Контур отсечения (или null, если используется граница страницы)

        // Цвет (хранится в нормализованном RGB 0..1 и исходном цветовом пространстве)
        this.colorSpace = 'DeviceGray';
        this.colorComponents = [0]; // черный по умолчанию
        this.rgb = { r: 0, g: 0, b: 0 };

        // Параметры обводки
        this.lineWidth = 1.0;
        this.lineCap = 0;       // 0 = butt, 1 = round, 2 = square
        this.lineJoin = 0;      // 0 = miter, 1 = round, 2 = bevel
        this.miterLimit = 10.0;
        this.dashArray = [];
        this.dashOffset = 0;
        this.flatness = 1.0;

        // Текущий шрифт (объект из словаря шрифтов или null)
        this.font = null;
    }

    clone() {
        const copy = new PSGState();
        copy.ctm = this.ctm.clone();
        copy.path = this.path.clone();
        copy.clipPath = this.clipPath ? this.clipPath.clone() : null;

        copy.colorSpace = this.colorSpace;
        copy.colorComponents = [...this.colorComponents];
        copy.rgb = { ...this.rgb };

        copy.lineWidth = this.lineWidth;
        copy.lineCap = this.lineCap;
        copy.lineJoin = this.lineJoin;
        copy.miterLimit = this.miterLimit;
        copy.dashArray = [...this.dashArray];
        copy.dashOffset = this.dashOffset;
        copy.flatness = this.flatness;

        copy.font = this.font;
        return copy;
    }
}

/**
 * Базовый абстрактный класс графического устройства (Output Device).
 * Управляет стеком GState, матрицами CTM, геометрией путей и вычислениями.
 * Наследники переопределяют защищенные методы `on*` для реального рендеринга (Canvas, SVG, PDF и т.д.).
 */
class BaseGraphicsDevice {
    constructor(options = {}) {
        this.width = options.width ?? 595;   // A4 по умолчанию (в пунктах 1/72 дюйма)
        this.height = options.height ?? 842;
        this.defaultMatrix = options.defaultMatrix
            ? options.defaultMatrix.clone()
            : PSMatrix.identity();

        this.gstateStack = [];
        this.gstate = new PSGState(this.defaultMatrix);
    }

    // ========================================================================
    // Хуки для переопределения в конкретных реализациях (Canvas, SVG, Null...)
    // ========================================================================

    /** Вызывается при заливке контура (fill / eofill) */
    onFill(path, gstate, windingRule, sourceLoc) {}

    /** Вызывается при обводке контура (stroke) */
    onStroke(path, gstate, sourceLoc) {}

    /** Вызывается при изменении области отсечения (clip / eoclip) */
    onClip(clipPath, gstate, windingRule, sourceLoc) {}

    /** Вызывается при сохранении состояния (gsave) */
    onGSave(gstate, sourceLoc) {}

    /** Вызывается при восстановлении состояния (grestore) */
    onGRestore(gstate, sourceLoc) {}

    /** Вызывается при выводе страницы (showpage) */
    onShowPage(gstate, sourceLoc) {}

    /** Вызывается при очистке страницы (erasepage) */
    onErasePage(gstate, sourceLoc) {}

    // ========================================================================
    // Управление стеком состояний (gsave / grestore / initgraphics)
    // ========================================================================

    gsave(sourceLoc = null) {
        this.gstateStack.push(this.gstate.clone());
        this.onGSave(this.gstate, sourceLoc);
    }

    grestore(sourceLoc = null) {
        if (this.gstateStack.length > 0) {
            this.gstate = this.gstateStack.pop();
            this.onGRestore(this.gstate, sourceLoc);
        }
        // По стандарту PostScript, если стек пуст, grestore сбрасывает к начальному состоянию без ошибки
    }

    grestoreall(sourceLoc = null) {
        while (this.gstateStack.length > 0) {
            this.gstate = this.gstateStack.pop();
            this.onGRestore(this.gstate, sourceLoc);
        }
    }

    initgraphics(sourceLoc = null) {
        this.gstate.ctm = this.defaultMatrix.clone();
        this.gstate.path = new PSPath();
        this.gstate.clipPath = null;
        this.setgray(0);
        this.gstate.lineWidth = 1.0;
        this.gstate.lineCap = 0;
        this.gstate.lineJoin = 0;
        this.gstate.miterLimit = 10.0;
        this.gstate.dashArray = [];
        this.gstate.dashOffset = 0;
    }

    // ========================================================================
    // Матричные преобразования (CTM)
    // ========================================================================

    translate(tx, ty) {
        const m = new PSMatrix(1, 0, 0, 1, tx, ty);
        this.gstate.ctm = m.multiply(this.gstate.ctm);
    }

    scale(sx, sy) {
        const m = new PSMatrix(sx, 0, 0, sy, 0, 0);
        this.gstate.ctm = m.multiply(this.gstate.ctm);
    }

    rotate(angleDeg) {
        const rad = (angleDeg * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const m = new PSMatrix(cos, sin, -sin, cos, 0, 0);
        this.gstate.ctm = m.multiply(this.gstate.ctm);
    }

    concat(matrix) {
        this.gstate.ctm = matrix.multiply(this.gstate.ctm);
    }

    setmatrix(matrix) {
        this.gstate.ctm = matrix.clone();
    }

    currentmatrix() {
        return this.gstate.ctm.clone();
    }

    transform(x, y, matrix = null) {
        const m = matrix || this.gstate.ctm;
        return m.transformPoint(x, y);
    }

    itransform(x, y, matrix = null) {
        const m = (matrix || this.gstate.ctm).invert();
        return m.transformPoint(x, y);
    }

    dtransform(dx, dy, matrix = null) {
        const m = matrix || this.gstate.ctm;
        return m.transformDistance(dx, dy);
    }

    idtransform(dx, dy, matrix = null) {
        const m = (matrix || this.gstate.ctm).invert();
        return m.transformDistance(dx, dy);
    }

    // ========================================================================
    // Построение путей (Path Construction)
    // ========================================================================

    newpath() {
        this.gstate.path = new PSPath();
    }

    currentpoint() {
        if (!this.gstate.path.currentPoint) {
            throw new PSError('nocurrentpoint', 'currentpoint');
        }
        const devPt = this.gstate.path.currentPoint;
        return this.itransform(devPt.x, devPt.y);
    }

    moveto(x, y, sourceLoc = null) {
        const devPt = this.transform(x, y);
        this.gstate.path.moveTo(devPt.x, devPt.y, sourceLoc);
    }

    rmoveto(dx, dy, sourceLoc = null) {
        if (!this.gstate.path.currentPoint) {
            throw new PSError('nocurrentpoint', 'rmoveto');
        }
        const dist = this.dtransform(dx, dy);
        const cur = this.gstate.path.currentPoint;
        this.gstate.path.moveTo(cur.x + dist.dx, cur.y + dist.dy, sourceLoc);
    }

    lineto(x, y, sourceLoc = null) {
        const devPt = this.transform(x, y);
        this.gstate.path.lineTo(devPt.x, devPt.y, sourceLoc);
    }

    rlineto(dx, dy, sourceLoc = null) {
        if (!this.gstate.path.currentPoint) {
            throw new PSError('nocurrentpoint', 'rlineto');
        }
        const dist = this.dtransform(dx, dy);
        const cur = this.gstate.path.currentPoint;
        this.gstate.path.lineTo(cur.x + dist.dx, cur.y + dist.dy, sourceLoc);
    }

    curveto(x1, y1, x2, y2, x3, y3, sourceLoc = null) {
        const p1 = this.transform(x1, y1);
        const p2 = this.transform(x2, y2);
        const p3 = this.transform(x3, y3);
        this.gstate.path.curveTo(p1.x, p1.y, p2.x, p2.y, p3.x, p3.y, sourceLoc);
    }

    rcurveto(dx1, dy1, dx2, dy2, dx3, dy3, sourceLoc = null) {
        if (!this.gstate.path.currentPoint) {
            throw new PSError('nocurrentpoint', 'rcurveto');
        }
        const curUser = this.currentpoint();
        this.curveto(
            curUser.x + dx1, curUser.y + dy1,
            curUser.x + dx2, curUser.y + dy2,
            curUser.x + dx3, curUser.y + dy3,
            sourceLoc
        );
    }

    /**
     * Аппроксимация дуги (arc / arcn) кубическими кривыми Безье в User Space
     */
    arc(cx, cy, r, angle1Deg, angle2Deg, clockwise = false, sourceLoc = null) {
        if (r < 0) throw new PSError('rangecheck', clockwise ? 'arcn' : 'arc');

        let a1 = (angle1Deg * Math.PI) / 180;
        let a2 = (angle2Deg * Math.PI) / 180;
        const twoPi = Math.PI * 2;

        if (!clockwise) {
            while (a2 < a1) a2 += twoPi;
        } else {
            while (a2 > a1) a2 -= twoPi;
        }

        const startX = cx + r * Math.cos(a1);
        const startY = cy + r * Math.sin(a1);

        if (!this.gstate.path.currentPoint) {
            this.moveto(startX, startY, sourceLoc);
        } else {
            this.lineto(startX, startY, sourceLoc);
        }

        const totalAngle = a2 - a1;
        if (Math.abs(totalAngle) < 1e-9) return;

        // Разбиваем дугу на сегменты не более 90 градусов (PI/2)
        const segments = Math.max(1, Math.ceil(Math.abs(totalAngle) / (Math.PI / 2)));
        const step = totalAngle / segments;

        for (let i = 0; i < segments; i++) {
            const theta1 = a1 + i * step;
            const theta2 = theta1 + step;
            const alpha = (4 / 3) * Math.tan((theta2 - theta1) / 4);

            const x0 = cx + r * Math.cos(theta1);
            const y0 = cy + r * Math.sin(theta1);
            const x3 = cx + r * Math.cos(theta2);
            const y3 = cy + r * Math.sin(theta2);

            const x1 = x0 - alpha * r * Math.sin(theta1);
            const y1 = y0 + alpha * r * Math.cos(theta1);
            const x2 = x3 + alpha * r * Math.sin(theta2);
            const y2 = y3 - alpha * r * Math.cos(theta2);

            this.curveto(x1, y1, x2, y2, x3, y3, sourceLoc);
        }
    }

    closepath(sourceLoc = null) {
        this.gstate.path.closePath(sourceLoc);
    }

    clippath(sourceLoc = null) {
        this.newpath();
        if (this.gstate.clipPath) {
            this.gstate.path = this.gstate.clipPath.clone();
        } else {
            // Граница устройства в Device Space -> преобразуем через текущую CTM
            const inv = this.gstate.ctm.invert();
            const p0 = inv.transformPoint(0, 0);
            const p1 = inv.transformPoint(this.width, 0);
            const p2 = inv.transformPoint(this.width, this.height);
            const p3 = inv.transformPoint(0, this.height);
            this.moveto(p0.x, p0.y, sourceLoc);
            this.lineto(p1.x, p1.y, sourceLoc);
            this.lineto(p2.x, p2.y, sourceLoc);
            this.lineto(p3.x, p3.y, sourceLoc);
            this.closepath(sourceLoc);
        }
    }

    pathbbox() {
        if (this.gstate.path.isEmpty()) {
            throw new PSError('nocurrentpoint', 'pathbbox');
        }
        const inv = this.gstate.ctm.invert();
        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

        const includePoint = (devX, devY) => {
            const u = inv.transformPoint(devX, devY);
            if (u.x < minX) minX = u.x;
            if (u.y < minY) minY = u.y;
            if (u.x > maxX) maxX = u.x;
            if (u.y > maxY) maxY = u.y;
        };

        for (const seg of this.gstate.path.segments) {
            if (seg.type === 'moveto' || seg.type === 'lineto') {
                includePoint(seg.x, seg.y);
            } else if (seg.type === 'curveto') {
                includePoint(seg.x1, seg.y1);
                includePoint(seg.x2, seg.y2);
                includePoint(seg.x3, seg.y3);
            }
        }
        return { llx: minX, lly: minY, urx: maxX, ury: maxY };
    }

    // ========================================================================
    // Параметры отрисовки (Цвет, толщина линии, штриховка)
    // ========================================================================

    _clamp01(v) {
        return Math.max(0, Math.min(1, v));
    }

    setgray(gray) {
        const g = this._clamp01(gray);
        this.gstate.colorSpace = 'DeviceGray';
        this.gstate.colorComponents = [g];
        this.gstate.rgb = { r: g, g: g, b: g };
    }

    currentgray() {
        const { r, g, b } = this.gstate.rgb;
        return 0.3 * r + 0.59 * g + 0.11 * b;
    }

    setrgbcolor(r, g, b) {
        const cr = this._clamp01(r);
        const cg = this._clamp01(g);
        const cb = this._clamp01(b);
        this.gstate.colorSpace = 'DeviceRGB';
        this.gstate.colorComponents = [cr, cg, cb];
        this.gstate.rgb = { r: cr, g: cg, b: cb };
    }

    currentrgbcolor() {
        return { ...this.gstate.rgb };
    }

    setcmykcolor(c, m, y, k) {
        const cc = this._clamp01(c);
        const cm = this._clamp01(m);
        const cy = this._clamp01(y);
        const ck = this._clamp01(k);
        this.gstate.colorSpace = 'DeviceCMYK';
        this.gstate.colorComponents = [cc, cm, cy, ck];
        this.gstate.rgb = {
            r: 1 - Math.min(1, cc + ck),
            g: 1 - Math.min(1, cm + ck),
            b: 1 - Math.min(1, cy + ck)
        };
    }

    setlinewidth(w) {
        this.gstate.lineWidth = Math.abs(w);
    }

    setlinecap(cap) {
        const c = Math.trunc(cap);
        if (c < 0 || c > 2) throw new PSError('rangecheck', 'setlinecap');
        this.gstate.lineCap = c;
    }

    setlinejoin(join) {
        const j = Math.trunc(join);
        if (j < 0 || j > 2) throw new PSError('rangecheck', 'setlinejoin');
        this.gstate.lineJoin = j;
    }

    setmiterlimit(limit) {
        if (limit < 1.0) throw new PSError('rangecheck', 'setmiterlimit');
        this.gstate.miterLimit = limit;
    }

    setdash(array, offset) {
        if (array.some(v => v < 0)) throw new PSError('rangecheck', 'setdash');
        if (array.length > 0 && array.every(v => v === 0)) throw new PSError('rangecheck', 'setdash');
        this.gstate.dashArray = [...array];
        this.gstate.dashOffset = offset;
    }

    setflat(flat) {
        this.gstate.flatness = Math.max(0.2, Math.min(100, flat));
    }

    // ========================================================================
    // Операторы рисования (Painting Operators)
    // ========================================================================

    fill(sourceLoc = null) {
        if (!this.gstate.path.isEmpty()) {
            this.onFill(this.gstate.path.clone(), this.gstate, 'nonzero', sourceLoc);
            this.newpath(); // По стандарту PS fill и stroke очищают текущий путь!
        }
    }

    eofill(sourceLoc = null) {
        if (!this.gstate.path.isEmpty()) {
            this.onFill(this.gstate.path.clone(), this.gstate, 'evenodd', sourceLoc);
            this.newpath();
        }
    }

    stroke(sourceLoc = null) {
        if (!this.gstate.path.isEmpty()) {
            this.onStroke(this.gstate.path.clone(), this.gstate, sourceLoc);
            this.newpath();
        }
    }

    clip(sourceLoc = null) {
        this.gstate.clipPath = this.gstate.path.clone();
        this.onClip(this.gstate.clipPath, this.gstate, 'nonzero', sourceLoc);
        // ВАЖНО: по стандарту PS оператор clip НЕ очищает текущий путь (в отличие от fill/stroke)!
    }

    eoclip(sourceLoc = null) {
        this.gstate.clipPath = this.gstate.path.clone();
        this.onClip(this.gstate.clipPath, this.gstate, 'evenodd', sourceLoc);
    }

    rectfill(x, y, width, height, sourceLoc = null) {
        this.gsave(sourceLoc);
        this.newpath();
        this.moveto(x, y, sourceLoc);
        this.rlineto(width, 0, sourceLoc);
        this.rlineto(0, height, sourceLoc);
        this.rlineto(-width, 0, sourceLoc);
        this.closepath(sourceLoc);
        this.fill(sourceLoc);
        this.grestore(sourceLoc);
    }

    rectstroke(x, y, width, height, sourceLoc = null) {
        this.gsave(sourceLoc);
        this.newpath();
        this.moveto(x, y, sourceLoc);
        this.rlineto(width, 0, sourceLoc);
        this.rlineto(0, height, sourceLoc);
        this.rlineto(-width, 0, sourceLoc);
        this.closepath(sourceLoc);
        this.stroke(sourceLoc);
        this.grestore(sourceLoc);
    }

    showpage(sourceLoc = null) {
        this.onShowPage(this.gstate, sourceLoc);
        this.initgraphics(sourceLoc);
    }

    erasepage(sourceLoc = null) {
        this.onErasePage(this.gstate, sourceLoc);
    }
}

/**
 * Контекст-заглушка (NullGraphicsDevice / Headless Device).
 * Полностью поддерживает все математические, матричные и стековые вычисления GState,
 * но не выполняет физическую отрисовку. Опционально ведет журнал операций (recordLog).
 */
class NullGraphicsDevice extends BaseGraphicsDevice {
    constructor(options = {}) {
        super(options);
        this.recordLog = Boolean(options.recordLog);
        this.operations = [];
    }

    _log(op, details = {}) {
        if (this.recordLog) {
            this.operations.push({ op, ...details });
        }
    }

    onFill(path, gstate, windingRule, sourceLoc) {
        this._log('fill', {
            windingRule,
            rgb: { ...gstate.rgb },
            segmentCount: path.segments.length,
            sourceLoc
        });
    }

    onStroke(path, gstate, sourceLoc) {
        this._log('stroke', {
            rgb: { ...gstate.rgb },
            lineWidth: gstate.lineWidth,
            segmentCount: path.segments.length,
            sourceLoc
        });
    }

    onClip(clipPath, gstate, windingRule, sourceLoc) {
        this._log('clip', {
            windingRule,
            segmentCount: clipPath.segments.length,
            sourceLoc
        });
    }

    onGSave(gstate, sourceLoc) {
        this._log('gsave', { depth: this.gstateStack.length, sourceLoc });
    }

    onGRestore(gstate, sourceLoc) {
        this._log('grestore', { depth: this.gstateStack.length, sourceLoc });
    }

    onShowPage(gstate, sourceLoc) {
        this._log('showpage', { sourceLoc });
    }

    onErasePage(gstate, sourceLoc) {
        this._log('erasepage', { sourceLoc });
    }
}

/**
 * Регистрация всех стандартных графических операторов в экземпляре PostScriptVM.
 * Связывает виртуальную машину (из PostScriptCore-v3.js) с любым наследником BaseGraphicsDevice.
 */
function installGraphicsOperators(vm, device) {
    if (!(device instanceof BaseGraphicsDevice)) {
        throw new Error('device must be an instance of BaseGraphicsDevice');
    }

    vm.graphicsDevice = device;

    const makeMatrixObj = (mat, sourceLoc = null) => {
        const items = mat.toArray().map(n => new PSObject('number', n, false, null));
        return new PSObject('array', items, false, sourceLoc);
    };

    const parseMatrixObj = (arrObj, cmdName) => {
        if (arrObj.type !== 'array' || arrObj.value.length !== 6) {
            throw new PSError('typecheck', cmdName, 'Expected 6-element matrix array');
        }
        const nums = arrObj.value.map(el => {
            if (el.type !== 'number') throw new PSError('typecheck', cmdName);
            return el.value;
        });
        return PSMatrix.fromArray(nums);
    };

    // --- Управление состоянием ---
    vm.defineOperator('gsave', function () {
        device.gsave(this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('grestore', function () {
        device.grestore(this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('grestoreall', function () {
        device.grestoreall(this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('initgraphics', function () {
        device.initgraphics(this.currentToken ? this.currentToken.sourceLoc : null);
    });

    // --- Матрицы и CTM ---
    vm.defineOperator('matrix', function () {
        this.push(makeMatrixObj(PSMatrix.identity()));
    });
    vm.defineOperator('identmatrix', function () {
        const arrObj = this.popType('array', 'identmatrix');
        if (arrObj.value.length !== 6) throw new PSError('rangecheck', 'identmatrix');
        const id = [1, 0, 0, 1, 0, 0];
        for (let i = 0; i < 6; i++) arrObj.value[i] = new PSObject('number', id[i], false, null);
        this.push(arrObj);
    });
    vm.defineOperator('currentmatrix', function () {
        const arrObj = this.popType('array', 'currentmatrix');
        if (arrObj.value.length !== 6) throw new PSError('rangecheck', 'currentmatrix');
        const cur = device.currentmatrix().toArray();
        for (let i = 0; i < 6; i++) arrObj.value[i] = new PSObject('number', cur[i], false, null);
        this.push(arrObj);
    });
    vm.defineOperator('setmatrix', function () {
        const arrObj = this.popType('array', 'setmatrix');
        device.setmatrix(parseMatrixObj(arrObj, 'setmatrix'));
    });
    vm.defineOperator('concat', function () {
        const arrObj = this.popType('array', 'concat');
        device.concat(parseMatrixObj(arrObj, 'concat'));
    });
    vm.defineOperator('invertmatrix', function () {
        const m2Obj = this.popType('array', 'invertmatrix');
        const m1Obj = this.popType('array', 'invertmatrix');
        if (m2Obj.value.length !== 6) throw new PSError('rangecheck', 'invertmatrix');
        const inv = parseMatrixObj(m1Obj, 'invertmatrix').invert().toArray();
        for (let i = 0; i < 6; i++) m2Obj.value[i] = new PSObject('number', inv[i], false, null);
        this.push(m2Obj);
    });

    // Полиморфные translate / scale / rotate (работают и с CTM, и с 6-элементной матрицей на стеке)
    vm.defineOperator('translate', function () {
        const top = this.pop('translate');
        if (top.type === 'array') {
            if (top.value.length !== 6) throw new PSError('rangecheck', 'translate');
            const ty = this.popType('number', 'translate').value;
            const tx = this.popType('number', 'translate').value;
            const res = [1, 0, 0, 1, tx, ty];
            for (let i = 0; i < 6; i++) top.value[i] = new PSObject('number', res[i], false, null);
            this.push(top);
        } else if (top.type === 'number') {
            const tx = this.popType('number', 'translate').value;
            device.translate(tx, top.value);
        } else {
            throw new PSError('typecheck', 'translate');
        }
    });

    vm.defineOperator('scale', function () {
        const top = this.pop('scale');
        if (top.type === 'array') {
            if (top.value.length !== 6) throw new PSError('rangecheck', 'scale');
            const sy = this.popType('number', 'scale').value;
            const sx = this.popType('number', 'scale').value;
            const res = [sx, 0, 0, sy, 0, 0];
            for (let i = 0; i < 6; i++) top.value[i] = new PSObject('number', res[i], false, null);
            this.push(top);
        } else if (top.type === 'number') {
            const sx = this.popType('number', 'scale').value;
            device.scale(sx, top.value);
        } else {
            throw new PSError('typecheck', 'scale');
        }
    });

    vm.defineOperator('rotate', function () {
        const top = this.pop('rotate');
        if (top.type === 'array') {
            if (top.value.length !== 6) throw new PSError('rangecheck', 'rotate');
            const deg = this.popType('number', 'rotate').value;
            const rad = (deg * Math.PI) / 180;
            const cos = Math.cos(rad);
            const sin = Math.sin(rad);
            const res = [cos, sin, -sin, cos, 0, 0];
            for (let i = 0; i < 6; i++) top.value[i] = new PSObject('number', res[i], false, null);
            this.push(top);
        } else if (top.type === 'number') {
            device.rotate(top.value);
        } else {
            throw new PSError('typecheck', 'rotate');
        }
    });

    const definePointTransformOp = (name, method) => {
        vm.defineOperator(name, function () {
            const top = this.pop(name);
            let mat = null;
            let y, x;
            if (top.type === 'array') {
                mat = parseMatrixObj(top, name);
                y = this.popType('number', name).value;
                x = this.popType('number', name).value;
            } else if (top.type === 'number') {
                y = top.value;
                x = this.popType('number', name).value;
            } else {
                throw new PSError('typecheck', name);
            }
            const res = device[method](x, y, mat);
            const outX = 'x' in res ? res.x : res.dx;
            const outY = 'y' in res ? res.y : res.dy;
            this.push(new PSObject('number', outX, false, null));
            this.push(new PSObject('number', outY, false, null));
        });
    };

    definePointTransformOp('transform', 'transform');
    definePointTransformOp('itransform', 'itransform');
    definePointTransformOp('dtransform', 'dtransform');
    definePointTransformOp('idtransform', 'idtransform');

    // --- Построение путей ---
    vm.defineOperator('newpath', () => device.newpath());
    vm.defineOperator('currentpoint', function () {
        const pt = device.currentpoint();
        this.push(new PSObject('number', pt.x, false, null));
        this.push(new PSObject('number', pt.y, false, null));
    });
    vm.defineOperator('moveto', function () {
        const y = this.popType('number', 'moveto').value;
        const x = this.popType('number', 'moveto').value;
        device.moveto(x, y, this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('rmoveto', function () {
        const dy = this.popType('number', 'rmoveto').value;
        const dx = this.popType('number', 'rmoveto').value;
        device.rmoveto(dx, dy, this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('lineto', function () {
        const y = this.popType('number', 'lineto').value;
        const x = this.popType('number', 'lineto').value;
        device.lineto(x, y, this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('rlineto', function () {
        const dy = this.popType('number', 'rlineto').value;
        const dx = this.popType('number', 'rlineto').value;
        device.rlineto(dx, dy, this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('curveto', function () {
        const y3 = this.popType('number', 'curveto').value;
        const x3 = this.popType('number', 'curveto').value;
        const y2 = this.popType('number', 'curveto').value;
        const x2 = this.popType('number', 'curveto').value;
        const y1 = this.popType('number', 'curveto').value;
        const x1 = this.popType('number', 'curveto').value;
        device.curveto(x1, y1, x2, y2, x3, y3, this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('rcurveto', function () {
        const dy3 = this.popType('number', 'rcurveto').value;
        const dx3 = this.popType('number', 'rcurveto').value;
        const dy2 = this.popType('number', 'rcurveto').value;
        const dx2 = this.popType('number', 'rcurveto').value;
        const dy1 = this.popType('number', 'rcurveto').value;
        const dx1 = this.popType('number', 'rcurveto').value;
        device.rcurveto(dx1, dy1, dx2, dy2, dx3, dy3, this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('arc', function () {
        const ang2 = this.popType('number', 'arc').value;
        const ang1 = this.popType('number', 'arc').value;
        const r = this.popType('number', 'arc').value;
        const y = this.popType('number', 'arc').value;
        const x = this.popType('number', 'arc').value;
        device.arc(x, y, r, ang1, ang2, false, this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('arcn', function () {
        const ang2 = this.popType('number', 'arcn').value;
        const ang1 = this.popType('number', 'arcn').value;
        const r = this.popType('number', 'arcn').value;
        const y = this.popType('number', 'arcn').value;
        const x = this.popType('number', 'arcn').value;
        device.arc(x, y, r, ang1, ang2, true, this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('closepath', function () {
        device.closepath(this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('clippath', function () {
        device.clippath(this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('pathbbox', function () {
        const box = device.pathbbox();
        this.push(new PSObject('number', box.llx, false, null));
        this.push(new PSObject('number', box.lly, false, null));
        this.push(new PSObject('number', box.urx, false, null));
        this.push(new PSObject('number', box.ury, false, null));
    });

    // --- Параметры графического состояния ---
    vm.defineOperator('setgray', function () {
        device.setgray(this.popType('number', 'setgray').value);
    });
    vm.defineOperator('currentgray', function () {
        this.push(new PSObject('number', device.currentgray(), false, null));
    });
    vm.defineOperator('setrgbcolor', function () {
        const b = this.popType('number', 'setrgbcolor').value;
        const g = this.popType('number', 'setrgbcolor').value;
        const r = this.popType('number', 'setrgbcolor').value;
        device.setrgbcolor(r, g, b);
    });
    vm.defineOperator('currentrgbcolor', function () {
        const { r, g, b } = device.currentrgbcolor();
        this.push(new PSObject('number', r, false, null));
        this.push(new PSObject('number', g, false, null));
        this.push(new PSObject('number', b, false, null));
    });
    vm.defineOperator('setcmykcolor', function () {
        const k = this.popType('number', 'setcmykcolor').value;
        const y = this.popType('number', 'setcmykcolor').value;
        const m = this.popType('number', 'setcmykcolor').value;
        const c = this.popType('number', 'setcmykcolor').value;
        device.setcmykcolor(c, m, y, k);
    });
    vm.defineOperator('setlinewidth', function () {
        device.setlinewidth(this.popType('number', 'setlinewidth').value);
    });
    vm.defineOperator('currentlinewidth', function () {
        this.push(new PSObject('number', device.gstate.lineWidth, false, null));
    });
    vm.defineOperator('setlinecap', function () {
        device.setlinecap(this.popType('number', 'setlinecap').value);
    });
    vm.defineOperator('currentlinecap', function () {
        this.push(new PSObject('number', device.gstate.lineCap, false, null));
    });
    vm.defineOperator('setlinejoin', function () {
        device.setlinejoin(this.popType('number', 'setlinejoin').value);
    });
    vm.defineOperator('currentlinejoin', function () {
        this.push(new PSObject('number', device.gstate.lineJoin, false, null));
    });
    vm.defineOperator('setmiterlimit', function () {
        device.setmiterlimit(this.popType('number', 'setmiterlimit').value);
    });
    vm.defineOperator('currentmiterlimit', function () {
        this.push(new PSObject('number', device.gstate.miterLimit, false, null));
    });
    vm.defineOperator('setdash', function () {
        const offset = this.popType('number', 'setdash').value;
        const arrObj = this.popType('array', 'setdash');
        const nums = arrObj.value.map(el => {
            if (el.type !== 'number') throw new PSError('typecheck', 'setdash');
            return el.value;
        });
        device.setdash(nums, offset);
    });
    vm.defineOperator('currentdash', function () {
        const arr = device.gstate.dashArray.map(n => new PSObject('number', n, false, null));
        this.push(new PSObject('array', arr, false, null));
        this.push(new PSObject('number', device.gstate.dashOffset, false, null));
    });
    vm.defineOperator('setflat', function () {
        device.setflat(this.popType('number', 'setflat').value);
    });
    vm.defineOperator('currentflat', function () {
        this.push(new PSObject('number', device.gstate.flatness, false, null));
    });

    // --- Отрисовка и отсечение ---
    vm.defineOperator('fill', function () {
        device.fill(this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('eofill', function () {
        device.eofill(this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('stroke', function () {
        device.stroke(this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('clip', function () {
        device.clip(this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('eoclip', function () {
        device.eoclip(this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('rectfill', function () {
        const h = this.popType('number', 'rectfill').value;
        const w = this.popType('number', 'rectfill').value;
        const y = this.popType('number', 'rectfill').value;
        const x = this.popType('number', 'rectfill').value;
        device.rectfill(x, y, w, h, this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('rectstroke', function () {
        const h = this.popType('number', 'rectstroke').value;
        const w = this.popType('number', 'rectstroke').value;
        const y = this.popType('number', 'rectstroke').value;
        const x = this.popType('number', 'rectstroke').value;
        device.rectstroke(x, y, w, h, this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('showpage', function () {
        device.showpage(this.currentToken ? this.currentToken.sourceLoc : null);
    });
    vm.defineOperator('erasepage', function () {
        device.erasepage(this.currentToken ? this.currentToken.sourceLoc : null);
    });
}

// Экспорт для Node.js / CommonJS
if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
        PSMatrix,
        PSPath,
        PSGState,
        BaseGraphicsDevice,
        NullGraphicsDevice,
        installGraphicsOperators
    };
}
