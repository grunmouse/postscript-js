/**
 * PostScriptCore v3 — Ядро интерпретатора PostScript (Level 2/3)
 * Поддержка сквозной трассировки координат (sourceLoc) и нескольких источников ввода (sourceId).
 */

/**
 * Базовый класс ошибок PostScript (соответствует стандарту Red Book / Ghostscript)
 */
class PSError extends Error {
    constructor(errorName, command = '', message = '', sourceLoc = null) {
        const locStr = sourceLoc
            ? ` [${sourceLoc.sourceId} @ line ${sourceLoc.start.line}, col ${sourceLoc.start.column}]`
            : '';
        super(`Error: /${errorName} in ${command}${locStr}${message ? ' -- ' + message : ''}`);
        this.psName = errorName;
        this.command = command;
        this.sourceLoc = sourceLoc;
    }
}

/**
 * Внутреннее исключение для реализации оператора `exit` в циклах
 */
class PSExitSignal {}

/**
 * Внутреннее исключение для реализации оператора `stop` (для `stopped`)
 */
class PSStopSignal {}

/**
 * Обертка над любым значением в PostScript.
 * Разделяет тип данных, флаг исполняемости и координаты в исходном коде.
 */
class PSObject {
    /**
     * @param {string} type - 'number' | 'boolean' | 'string' | 'name' | 'array' | 'dict' | 'operator' | 'mark' | 'null' | 'save' | 'file'
     * @param {*} value
     * @param {boolean} executable
     * @param {Object|null} sourceLoc - { sourceId, start: { offset, line, column }, end: { offset, line, column }, raw } или null для вычисленных значений
     */
    constructor(type, value, executable = false, sourceLoc = null, callLoc = null) {
        this.type = type;
        this.value = value;
        this.executable = executable;
        this.sourceLoc = sourceLoc;
        this.callLoc = callLoc;
    }
	
    /**
     * Создает копию объекта (с сохранением или заменой флага исполняемости / координат)
     */
    cloneWith(attrubutes) {
		attrubutes = attrubutes ?? {};
		const executable = attrubutes.executable ?? this.executable;
		const sourceLoc = attrubutes.sourceLoc ?? this.sourceLoc;
		const callLoc = attrubutes.callLoc ?? this.callLoc;
        return new PSObject(this.type, this.value, executable, sourceLoc, callLoc);
    }
	
}

/**
 * Лексер (Сканер) PostScript с поддержкой sourceId, точных координат и синтаксиса Ghostscript
 */
class PSScanner {
    /**
     * @param {string} input - Исходный код
     * @param {Function} dictStackResolver - Функция разрешения //name
     * @param {string} sourceId - Идентификатор файла или потока ввода (по умолчанию '<anonymous>')
     */
    constructor(input, dictStackResolver, sourceId = '<anonymous>') {
        this.input = input;
        this.sourceId = sourceId;
        this.pos = 0;
        this.line = 1;
        this.column = 1;
        this.len = input.length;
        this.resolveImmediateName = dictStackResolver;
    }

    getPos() {
        return {
            offset: this.pos,
            line: this.line,
            column: this.column
        };
    }

    makeLoc(startPos, endPos) {
        return {
            sourceId: this.sourceId,
            start: startPos,
            end: endPos,
            raw: this.input.slice(startPos.offset, endPos.offset)
        };
    }

    advance(count = 1) {
        for (let i = 0; i < count && this.pos < this.len; i++) {
            const ch = this.input[this.pos];
            if (ch === '\r') {
                this.pos++;
                if (this.pos < this.len && this.input[this.pos] === '\n') {
                    this.pos++;
                }
                this.line++;
                this.column = 1;
            } else if (ch === '\n') {
                this.pos++;
                this.line++;
                this.column = 1;
            } else {
                this.pos++;
                this.column++;
            }
        }
    }

    isWhitespace(ch) {
        return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\0';
    }

    isDelimiter(ch) {
        return ch === '(' || ch === ')' || ch === '<' || ch === '>' ||
               ch === '[' || ch === ']' || ch === '{' || ch === '}' ||
               ch === '/' || ch === '%';
    }

    skipWhitespaceAndComments() {
        while (this.pos < this.len) {
            const ch = this.input[this.pos];
            if (this.isWhitespace(ch)) {
                this.advance(1);
            } else if (ch === '%') {
                while (this.pos < this.len && this.input[this.pos] !== '\n' && this.input[this.pos] !== '\r') {
                    this.advance(1);
                }
            } else {
                break;
            }
        }
    }

    readString() {
        const startPos = this.getPos();
        this.advance(1); // пропускаем '('
        let depth = 1;
        let result = '';

        while (this.pos < this.len && depth > 0) {
            const ch = this.input[this.pos];

            if (ch === '\\') {
                this.advance(1);
                if (this.pos >= this.len) {
                    throw new PSError('syntaxerror', 'scanner', 'Unexpected EOF in string escape', this.makeLoc(startPos, this.getPos()));
                }
                const esc = this.input[this.pos];
                switch (esc) {
                    case 'n': result += '\n'; this.advance(1); break;
                    case 'r': result += '\r'; this.advance(1); break;
                    case 't': result += '\t'; this.advance(1); break;
                    case 'b': result += '\b'; this.advance(1); break;
                    case 'f': result += '\f'; this.advance(1); break;
                    case '\\': result += '\\'; this.advance(1); break;
                    case '(': result += '('; this.advance(1); break;
                    case ')': result += ')'; this.advance(1); break;
                    case '\n':
                    case '\r':
                        this.advance(1); // advance корректно обработает \r\n
                        break;
                    default:
                        if (esc >= '0' && esc <= '7') {
                            let oct = esc;
                            this.advance(1);
                            for (let i = 0; i < 2 && this.pos < this.len; i++) {
                                const next = this.input[this.pos];
                                if (next >= '0' && next <= '7') {
                                    oct += next;
                                    this.advance(1);
                                } else {
                                    break;
                                }
                            }
                            result += String.fromCharCode(parseInt(oct, 8) & 0xFF);
                        } else {
                            result += esc;
                            this.advance(1);
                        }
                }
            } else if (ch === '(') {
                depth++;
                result += '(';
                this.advance(1);
            } else if (ch === ')') {
                depth--;
                if (depth > 0) result += ')';
                this.advance(1);
            } else {
                result += ch;
                this.advance(1);
            }
        }

        const endPos = this.getPos();
        if (depth !== 0) {
            throw new PSError('syntaxerror', 'scanner', 'Unbalanced parentheses in string', this.makeLoc(startPos, endPos));
        }
        return new PSObject('string', result, false, this.makeLoc(startPos, endPos));
    }

    readHexString() {
        const startPos = this.getPos();
        this.advance(1); // пропускаем '<'
        let hex = '';
        while (this.pos < this.len) {
            const ch = this.input[this.pos];
            if (ch === '>') {
                this.advance(1);
                if (hex.length % 2 === 1) hex += '0';
                let str = '';
                for (let i = 0; i < hex.length; i += 2) {
                    str += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16));
                }
                return new PSObject('string', str, false, this.makeLoc(startPos, this.getPos()));
            }
            if (this.isWhitespace(ch)) {
                this.advance(1);
                continue;
            }
            if (/[0-9a-fA-F]/.test(ch)) {
                hex += ch;
                this.advance(1);
            } else {
                throw new PSError('syntaxerror', 'scanner', `Invalid hex char: ${ch}`, this.makeLoc(startPos, this.getPos()));
            }
        }
        throw new PSError('syntaxerror', 'scanner', 'Unterminated hex string', this.makeLoc(startPos, this.getPos()));
    }

    readASCII85String() {
        const startPos = this.getPos();
        this.advance(2); // пропускаем '<~'
        let chunks = [];
        let group = [];

        while (this.pos < this.len) {
            const ch = this.input[this.pos];
            if (ch === '~' && this.input[this.pos + 1] === '>') {
                this.advance(2);
                if (group.length > 0) {
                    if (group.length === 1) {
                        throw new PSError('syntaxerror', 'scanner', 'Invalid ASCII85 final tuple', this.makeLoc(startPos, this.getPos()));
                    }
                    const pad = 5 - group.length;
                    for (let i = 0; i < pad; i++) group.push(84); // дополняем 'u' (84)
                    let val = 0;
                    for (let i = 0; i < 5; i++) val = val * 85 + group[i];
                    const bytes = [(val >>> 24) & 0xFF, (val >>> 16) & 0xFF, (val >>> 8) & 0xFF, val & 0xFF];
                    chunks.push(...bytes.slice(0, 4 - pad));
                }
                const str = String.fromCharCode(...chunks);
                return new PSObject('string', str, false, this.makeLoc(startPos, this.getPos()));
            }
            if (this.isWhitespace(ch)) {
                this.advance(1);
                continue;
            }
            if (ch === 'z' && group.length === 0) {
                chunks.push(0, 0, 0, 0);
                this.advance(1);
                continue;
            }
            const code = ch.charCodeAt(0);
            if (code >= 33 && code <= 117) {
                group.push(code - 33);
                this.advance(1);
                if (group.length === 5) {
                    let val = 0;
                    for (let i = 0; i < 5; i++) val = val * 85 + group[i];
                    chunks.push((val >>> 24) & 0xFF, (val >>> 16) & 0xFF, (val >>> 8) & 0xFF, val & 0xFF);
                    group = [];
                }
            } else {
                throw new PSError('syntaxerror', 'scanner', `Invalid ASCII85 char: ${ch}`, this.makeLoc(startPos, this.getPos()));
            }
        }
        throw new PSError('syntaxerror', 'scanner', 'Unterminated ASCII85 string', this.makeLoc(startPos, this.getPos()));
    }

    readWord() {
        const start = this.pos;
        while (this.pos < this.len) {
            const ch = this.input[this.pos];
            if (this.isWhitespace(ch) || this.isDelimiter(ch)) break;
            this.advance(1);
        }
        return this.input.slice(start, this.pos);
    }

    parseNumberOrName(word, loc) {
        // 1. Числа с основанием: base#number (например, 16#FF, 8#77, 2#101)
        const radixMatch = /^([2-9]|[12][0-9]|3[0-6])#([0-9a-zA-Z]+)$/.exec(word);
        if (radixMatch) {
            const base = parseInt(radixMatch[1], 10);
            const digits = radixMatch[2];
            const validChars = '0123456789abcdefghijklmnopqrstuvwxyz'.slice(0, base);
            if ([...digits.toLowerCase()].every(c => validChars.includes(c))) {
                return new PSObject('number', parseInt(digits, base), false, loc);
            }
        }

        // 2. Обычные целые и вещественные числа
        if (/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(word)) {
            return new PSObject('number', Number(word), false, loc);
        }

        // 3. Исполняемое имя
        return new PSObject('name', word, true, loc);
    }

    /**
     * Читает один следующий токен (или целую процедуру { ... } как исполняемый массив)
     */
    nextToken() {
        this.skipWhitespaceAndComments();
        if (this.pos >= this.len) return null;

        const startPos = this.getPos();
        const ch = this.input[this.pos];

        if (ch === '(') return this.readString();

        if (ch === '<') {
            if (this.input[this.pos + 1] === '<') {
                this.advance(2);
                return new PSObject('name', '<<', true, this.makeLoc(startPos, this.getPos()));
            }
            if (this.input[this.pos + 1] === '~') {
                return this.readASCII85String();
            }
            return this.readHexString();
        }

        if (ch === '>') {
            if (this.input[this.pos + 1] === '>') {
                this.advance(2);
                return new PSObject('name', '>>', true, this.makeLoc(startPos, this.getPos()));
            }
            throw new PSError('syntaxerror', 'scanner', 'Unmatched >', this.makeLoc(startPos, this.getPos()));
        }

        if (ch === '[' || ch === ']') {
            this.advance(1);
            return new PSObject('name', ch, true, this.makeLoc(startPos, this.getPos()));
        }

        if (ch === '{') {
            this.advance(1);
            const procItems = [];
            while (true) {
                this.skipWhitespaceAndComments();
                if (this.pos >= this.len) {
                    throw new PSError('syntaxerror', 'scanner', 'Unmatched {', this.makeLoc(startPos, this.getPos()));
                }
                if (this.input[this.pos] === '}') {
                    this.advance(1);
                    break;
                }
                procItems.push(this.nextToken());
            }
            return new PSObject('array', procItems, true, this.makeLoc(startPos, this.getPos()));
        }

        if (ch === '}') {
            throw new PSError('syntaxerror', 'scanner', 'Unmatched }', this.makeLoc(startPos, this.getPos()));
        }

        if (ch === '/') {
            this.advance(1);
            // Немедленно вычисляемое имя: //name (Level 2)
            if (this.input[this.pos] === '/') {
                this.advance(1);
                const name = this.readWord();
                const loc = this.makeLoc(startPos, this.getPos());
                if (!this.resolveImmediateName) {
                    throw new PSError('undefined', `//${name}`, '', loc);
                }
                const resolved = this.resolveImmediateName(name);
                if (!resolved) {
                    throw new PSError('undefined', `//${name}`, '', loc);
                }
                // Возвращаем копию найденного объекта, но с координатами подстановки `//name`
                return new PSObject(resolved.type, resolved.value, resolved.executable, loc);
            }
            const name = this.readWord();
            return new PSObject('name', name, false, this.makeLoc(startPos, this.getPos()));
        }

        const word = this.readWord();
        const loc = this.makeLoc(startPos, this.getPos());
        return this.parseNumberOrName(word, loc);
    }
}

/**
 * Ядро виртуальной машины PostScript
 */
class PostScriptVM {
    /**
     * @param {Object} options
     * @param {Function} [options.onBeforeExecute] - Хук трассировки: (obj, vm) => void
     * @param {Function} [options.fileLoader] - Загрузчик внешних файлов для оператора `run`: (filename) => string | { code: string, sourceId?: string }
     */
    constructor(options = {}) {
        this.opStack = [];
        this.dictStack = [];
        this.execStack = []; // Стек активных токенов/источников (call stack / execution stack)
        this.sources = new Map(); // Реестр загруженных исходников: sourceId -> code

        this.currentToken = null;
        this.onBeforeExecute = options.onBeforeExecute || null;
        this.fileLoader = options.fileLoader || null;

        this.systemDict = new Map();
        this.globalDict = new Map();
        this.userDict = new Map();

        this.dictStack.push(new PSObject('dict', this.systemDict, false, null));
        this.dictStack.push(new PSObject('dict', this.globalDict, false, null));
        this.dictStack.push(new PSObject('dict', this.userDict, false, null));

        this._registerCoreOperators();
    }


    // --- Управление источниками кода ---

    /**
     * Регистрирует исходный текст в виртуальном реестре файлов/потоков
     * @param {string} sourceId - Имя файла или идентификатор потока
     * @param {string} code - Текст на PostScript
     */
    registerSource(sourceId, code) {
        this.sources.set(sourceId, code);
    }

    /**
     * Извлекает подстроку исходного кода по объекту sourceLoc
     * @param {Object} sourceLoc
     * @returns {string|null}
     */
    getSourceSnippet(sourceLoc) {
        if (!sourceLoc) return null;
        if (typeof sourceLoc.raw === 'string') return sourceLoc.raw;
        const src = this.sources.get(sourceLoc.sourceId);
        if (typeof src !== 'string') return null;
        return src.slice(sourceLoc.start.offset, sourceLoc.end.offset);
    }
	
	// --- Вспомогательные методы для стека выполнения
	getSourceLoc(){
		let last = this.execStack.findLast((obj)=>(obj.sourceLoc));
		
		return last ? last.sourceLoc : null;
	}
	
	stackTrace(){
		let locks = this.execStack.filter((obj)=>(obj.sourceLoc));
		locks.reverse();
		return locks;
	}


    // --- Вспомогательные методы стека и словарей ---

    push(psObj) {
        if (!(psObj instanceof PSObject)) {
            throw new Error('Internal VM error: only PSObject instances can be pushed to opStack');
        }
        this.opStack.push(psObj);
    }

    pop(cmdName = '') {
        if (this.opStack.length === 0) {
            throw new PSError('stackunderflow', cmdName, '', this.currentToken?.sourceLoc || null);
        }
        return this.opStack.pop();
    }

    popType(expectedType, cmdName = '') {
        const obj = this.pop(cmdName);
        if (obj.type !== expectedType) {
            throw new PSError(
                'typecheck',
                cmdName,
                `Expected ${expectedType}, got ${obj.type}`,
                this.currentToken?.sourceLoc || obj.sourceLoc || null
            );
        }
        return obj;
    }

    lookup(key) {
        for (let i = this.dictStack.length - 1; i >= 0; i--) {
            const dict = this.dictStack[i].value;
            if (dict.has(key)) {
				let value = dict.get(key);
                return { value: value, dictObj: this.dictStack[i] };
            }
        }
        return null;
    }

    defineOperator(name, fn) {
        this.systemDict.set(name, new PSObject('operator', fn, true, null));
    }

    // --- Выполнение ---

    /**
     * Главная точка входа: парсит и исполняет строку с кодом PostScript.
     * @param {string} code - Код на PostScript
     * @param {string} [sourceId='<main>'] - Идентификатор файла или потока для поля sourceLoc.sourceId
     */
    run(code, sourceId = '<main>') {
        this.registerSource(sourceId, code);

        const scanner = new PSScanner(
            code,
            (name) => {
                const found = this.lookup(name);
                return found ? found.value : null;
            },
            sourceId
        );

        let token;
        while ((token = scanner.nextToken()) !== null) {
            this.evalObject(token);
        }
    }

    /**
     * Вычисление одного объекта по правилам PostScript
     */
    evalObject(obj) {
        const prevToken = this.currentToken;
        this.currentToken = obj;
        this.execStack.push(obj);

        try {
            if (this.onBeforeExecute) {
                this.onBeforeExecute(obj, this);
            }

            // Неисполняемые объекты (литералы) просто кладутся на стек со своими sourceLoc
            if (!obj.executable) {
                this.push(obj);
                return;
            }

            switch (obj.type) {
                case 'operator':
                    obj.value.call(this);
                    break;

                case 'name': {
                    const found = this.lookup(obj.value);
                    if (!found) {
                        throw new PSError('undefined', obj.value, '', obj.sourceLoc);
                    }
                    const target = found.value;
                    if (target.executable) {
                        if (target.type === 'array') {
                            this.execProcedure(target);
                        } else {
                            this.evalObject(target);
                        }
                    } else {
                        this.push(target);
                    }
                    break;
                }

                case 'array':
                    // Процедура { ... }, встреченная напрямую в потоке, кладется на стек как значение
                    this.push(obj);
                    break;

                default:
                    this.push(obj);
            }
        } finally {
            this.execStack.pop();
            this.currentToken = prevToken;
        }
    }

    /**
     * Непосредственное исполнение тела процедуры { ... }
     */
    execProcedure(procObj) {
        if (procObj.type !== 'array') {
            this.evalObject(procObj);
            return;
        }
        for (const item of procObj.value) {
            this.evalObject(item);
        }
    }

    // --- Базовые операторы ядра ---

    _registerCoreOperators() {
        // Системные константы (sourceLoc = null)
        this.systemDict.set('true', new PSObject('boolean', true, false, null));
        this.systemDict.set('false', new PSObject('boolean', false, false, null));
        this.systemDict.set('null', new PSObject('null', null, false, null));
        this.systemDict.set('systemdict', this.dictStack[0]);
        this.systemDict.set('globaldict', this.dictStack[1]);
        this.systemDict.set('userdict', this.dictStack[2]);

        // --- Манипуляции со стеком (перемещаемые объекты сохраняют свои исходные sourceLoc) ---
        this.defineOperator('pop', () => {
            this.pop('pop');
        });

        this.defineOperator('exch', () => {
            const b = this.pop('exch');
            const a = this.pop('exch');
            this.push(b);
            this.push(a);
        });

        this.defineOperator('dup', () => {
            const a = this.pop('dup');
            this.push(a);
            this.push(a);
        });

        this.defineOperator('index', () => {
            const nObj = this.popType('number', 'index');
            const n = Math.trunc(nObj.value);
            if (n < 0 || n >= this.opStack.length) {
                throw new PSError('rangecheck', 'index', '', this.currentToken?.sourceLoc);
            }
            this.push(this.opStack[this.opStack.length - 1 - n]);
        });

        this.defineOperator('roll', () => {
            const jObj = this.popType('number', 'roll');
            const nObj = this.popType('number', 'roll');
            const n = Math.trunc(nObj.value);
            const j = Math.trunc(jObj.value);

            if (n < 0 || n > this.opStack.length) {
                throw new PSError('rangecheck', 'roll', '', this.currentToken?.sourceLoc);
            }
            if (n === 0) return;

            const slice = this.opStack.splice(this.opStack.length - n, n);
            const shift = ((j % n) + n) % n;
            const rolled = slice.slice(n - shift).concat(slice.slice(0, n - shift));
            this.opStack.push(...rolled);
        });

        this.defineOperator('clear', () => {
            this.opStack.length = 0;
        });

        this.defineOperator('count', () => {
            // Вычисленное значение -> sourceLoc = null
            this.push(new PSObject('number', this.opStack.length, false, null));
        });

        this.defineOperator('mark', () => {
            this.push(new PSObject('mark', 'mark', false, this.currentToken?.sourceLoc || null));
        });

        this.defineOperator('[', () => {
            this.push(new PSObject('mark', '[', false, this.currentToken?.sourceLoc || null));
        });

        this.defineOperator(']', () => {
            const closeLoc = this.currentToken?.sourceLoc || null;
            const items = [];
            while (this.opStack.length > 0) {
                const item = this.opStack.pop();
                if (item.type === 'mark') {
                    // Если обе скобки из одного файла/потока, вычисляем точный диапазон [ ... ]
                    let arrayLoc = null;
                    if (
                        item.sourceLoc &&
                        closeLoc &&
                        item.sourceLoc.sourceId === closeLoc.sourceId &&
                        this.sources.has(closeLoc.sourceId)
                    ) {
                        const src = this.sources.get(closeLoc.sourceId);
                        arrayLoc = {
                            sourceId: closeLoc.sourceId,
                            start: item.sourceLoc.start,
                            end: closeLoc.end,
                            raw: src.slice(item.sourceLoc.start.offset, closeLoc.end.offset)
                        };
                    }
                    this.push(new PSObject('array', items.reverse(), false, arrayLoc));
                    return;
                }
                items.push(item);
            }
            throw new PSError('unmatchedmark', ']', '', closeLoc);
        });

        this.defineOperator('cleartomark', () => {
            while (this.opStack.length > 0) {
                if (this.opStack.pop().type === 'mark') return;
            }
            throw new PSError('unmatchedmark', 'cleartomark', '', this.currentToken?.sourceLoc);
        });

        this.defineOperator('counttomark', () => {
            for (let i = this.opStack.length - 1, count = 0; i >= 0; i--, count++) {
                if (this.opStack[i].type === 'mark') {
                    this.push(new PSObject('number', count, false, null));
                    return;
                }
            }
            throw new PSError('unmatchedmark', 'counttomark', '', this.currentToken?.sourceLoc);
        });

        // --- Словари ---
        this.defineOperator('dict', () => {
            this.popType('number', 'dict');
            this.push(new PSObject('dict', new Map(), false, null));
        });

        this.defineOperator('<<', () => {
            this.push(new PSObject('mark', '<<', false, this.currentToken?.sourceLoc || null));
        });

        this.defineOperator('>>', () => {
            const closeLoc = this.currentToken?.sourceLoc || null;
            const pairs = [];
            while (this.opStack.length > 0) {
                const val = this.opStack.pop();
                if (val.type === 'mark') {
                    const map = new Map();
                    for (let i = pairs.length - 1; i >= 0; i -= 2) {
                        const k = pairs[i];
                        const v = pairs[i - 1];
                        const keyStr = (k.type === 'name' || k.type === 'string') ? k.value : String(k.value);
                        map.set(keyStr, v);
                    }
                    let dictLoc = null;
                    if (
                        val.sourceLoc &&
                        closeLoc &&
                        val.sourceLoc.sourceId === closeLoc.sourceId &&
                        this.sources.has(closeLoc.sourceId)
                    ) {
                        const src = this.sources.get(closeLoc.sourceId);
                        dictLoc = {
                            sourceId: closeLoc.sourceId,
                            start: val.sourceLoc.start,
                            end: closeLoc.end,
                            raw: src.slice(val.sourceLoc.start.offset, closeLoc.end.offset)
                        };
                    }
                    this.push(new PSObject('dict', map, false, dictLoc));
                    return;
                }
                pairs.push(val);
            }
            throw new PSError('unmatchedmark', '>>', '', closeLoc);
        });

        this.defineOperator('begin', () => {
            const dictObj = this.popType('dict', 'begin');
            this.dictStack.push(dictObj);
        });

        this.defineOperator('end', () => {
            if (this.dictStack.length <= 3) {
                throw new PSError('dictstackunderflow', 'end', '', this.currentToken?.sourceLoc);
            }
            this.dictStack.pop();
        });

        this.defineOperator('def', () => {
            const val = this.pop('def');
            const keyObj = this.pop('def');
            const key = (keyObj.type === 'name' || keyObj.type === 'string') ? keyObj.value : String(keyObj.value);
            const currentDict = this.dictStack[this.dictStack.length - 1].value;
            currentDict.set(key, val);
        });

        this.defineOperator('load', () => {
            const keyObj = this.pop('load');
            const key = (keyObj.type === 'name' || keyObj.type === 'string') ? keyObj.value : String(keyObj.value);
            const found = this.lookup(key);
            if (!found) {
                throw new PSError('undefined', key, '', this.currentToken?.sourceLoc);
            }
            this.push(found.value);
        });

        this.defineOperator('store', () => {
            const val = this.pop('store');
            const keyObj = this.pop('store');
            const key = (keyObj.type === 'name' || keyObj.type === 'string') ? keyObj.value : String(keyObj.value);
            const found = this.lookup(key);
            if (found) {
                found.dictObj.value.set(key, val);
            } else {
                this.dictStack[this.dictStack.length - 1].value.set(key, val);
            }
        });

        this.defineOperator('where', () => {
            const keyObj = this.pop('where');
            const key = (keyObj.type === 'name' || keyObj.type === 'string') ? keyObj.value : String(keyObj.value);
            const found = this.lookup(key);
            if (found) {
                this.push(found.dictObj);
                this.push(new PSObject('boolean', true, false, null));
            } else {
                this.push(new PSObject('boolean', false, false, null));
            }
        });

        this.defineOperator('known', () => {
            const keyObj = this.pop('known');
            const dictObj = this.popType('dict', 'known');
            const key = (keyObj.type === 'name' || keyObj.type === 'string') ? keyObj.value : String(keyObj.value);
            this.push(new PSObject('boolean', dictObj.value.has(key), false, null));
        });

        this.defineOperator('currentdict', () => {
            this.push(this.dictStack[this.dictStack.length - 1]);
        });

        // --- Управление выполнением, bind, run (поддержка множества файлов/потоков) ---
        this.defineOperator('exec', () => {
            const obj = this.pop('exec');
            if (obj.executable && obj.type === 'array') {
                this.execProcedure(obj);
            } else {
                this.evalObject(obj);
            }
        });

        this.defineOperator('run', () => {
            const filenameObj = this.popType('string', 'run');
            const filename = filenameObj.value;

            let code = null;
            let sourceId = filename;

            if (this.sources.has(filename)) {
                code = this.sources.get(filename);
            } else if (typeof this.fileLoader === 'function') {
                const loaded = this.fileLoader(filename);
                if (typeof loaded === 'string') {
                    code = loaded;
                } else if (loaded && typeof loaded.code === 'string') {
                    code = loaded.code;
                    if (loaded.sourceId) sourceId = loaded.sourceId;
                }
            }

            if (typeof code !== 'string') {
                throw new PSError('undefinedfilename', 'run', filename, this.currentToken?.sourceLoc || filenameObj.sourceLoc);
            }

            this.run(code, sourceId);
        });

        this.defineOperator('stopped', () => {
            const proc = this.pop('stopped');
            try {
                if (proc.executable && proc.type === 'array') {
                    this.execProcedure(proc);
                } else {
                    this.evalObject(proc);
                }
                this.push(new PSObject('boolean', false, false, null));
            } catch (e) {
                if (e instanceof PSStopSignal || e instanceof PSError) {
                    this.push(new PSObject('boolean', true, false, null));
                } else {
                    throw e;
                }
            }
        });

        this.defineOperator('stop', () => {
            throw new PSStopSignal();
        });

        this.defineOperator('bind', () => {
            const procObj = this.popType('array', 'bind');
            const bindRecursive = (arrObj) => {
                const newItems = arrObj.value.map(item => {
                    if (item.executable && item.type === 'name') {
                        const found = this.lookup(item.value);
                        if (found && found.value.type === 'operator') {
                            // Оператор наследует sourceLoc исходного имени, которое он заменил
                            return new PSObject('operator', found.value.value, true, item.sourceLoc);
                        }
                    } else if (item.executable && item.type === 'array') {
                        return bindRecursive(item);
                    }
                    return item;
                });
                return new PSObject('array', newItems, arrObj.executable, arrObj.sourceLoc);
            };
            this.push(bindRecursive(procObj));
        });

        this.defineOperator('cvx', () => {
            const obj = this.pop('cvx');
            this.push(new PSObject(obj.type, obj.value, true, obj.sourceLoc));
        });

        this.defineOperator('cvlit', () => {
            const obj = this.pop('cvlit');
            this.push(new PSObject(obj.type, obj.value, false, obj.sourceLoc));
        });

        this.defineOperator('xcheck', () => {
            const obj = this.pop('xcheck');
            this.push(new PSObject('boolean', obj.executable, false, null));
        });

        this.defineOperator('type', () => {
            const obj = this.pop('type');
            this.push(new PSObject('name', `${obj.type}type`, true, null));
        });

        // --- Условия и циклы ---
        this.defineOperator('if', () => {
            const proc = this.popType('array', 'if');
            const cond = this.popType('boolean', 'if');
            if (cond.value) {
                this.execProcedure(proc);
            }
        });

        this.defineOperator('ifelse', () => {
            const procFalse = this.popType('array', 'ifelse');
            const procTrue = this.popType('array', 'ifelse');
            const cond = this.popType('boolean', 'ifelse');
            this.execProcedure(cond.value ? procTrue : procFalse);
        });

        this.defineOperator('exit', () => {
            throw new PSExitSignal();
        });

        this.defineOperator('repeat', () => {
            const proc = this.popType('array', 'repeat');
            const countObj = this.popType('number', 'repeat');
            const count = Math.trunc(countObj.value);
            if (count < 0) throw new PSError('rangecheck', 'repeat', '', this.currentToken?.sourceLoc);
            try {
                for (let i = 0; i < count; i++) {
                    this.execProcedure(proc);
                }
            } catch (e) {
                if (!(e instanceof PSExitSignal)) throw e;
            }
        });

        this.defineOperator('loop', () => {
            const proc = this.popType('array', 'loop');
            try {
                while (true) {
                    this.execProcedure(proc);
                }
            } catch (e) {
                if (!(e instanceof PSExitSignal)) throw e;
            }
        });

        this.defineOperator('for', () => {
            const proc = this.popType('array', 'for');
            const limit = this.popType('number', 'for').value;
            const inc = this.popType('number', 'for').value;
            const init = this.popType('number', 'for').value;

            if (inc === 0) throw new PSError('rangecheck', 'for', '', this.currentToken?.sourceLoc);
            try {
                if (inc > 0) {
                    for (let v = init; v <= limit; v += inc) {
                        // Переменная цикла вычисляется -> sourceLoc = null
                        this.push(new PSObject('number', v, false, null));
                        this.execProcedure(proc);
                    }
                } else {
                    for (let v = init; v >= limit; v += inc) {
                        this.push(new PSObject('number', v, false, null));
                        this.execProcedure(proc);
                    }
                }
            } catch (e) {
                if (!(e instanceof PSExitSignal)) throw e;
            }
        });

        this.defineOperator('forall', () => {
            const proc = this.popType('array', 'forall');
            const target = this.pop('forall');
            try {
                if (target.type === 'array') {
                    for (const item of target.value) {
                        this.push(item); // Элементы массива сохраняют свои исходные sourceLoc
                        this.execProcedure(proc);
                    }
                } else if (target.type === 'string') {
                    for (let i = 0; i < target.value.length; i++) {
                        // Коды символов вычисляются -> sourceLoc = null
                        this.push(new PSObject('number', target.value.charCodeAt(i), false, null));
                        this.execProcedure(proc);
                    }
                } else if (target.type === 'dict') {
                    for (const [k, v] of target.value.entries()) {
                        this.push(new PSObject('name', k, false, null));
                        this.push(v);
                        this.execProcedure(proc);
                    }
                } else {
                    throw new PSError('typecheck', 'forall', '', this.currentToken?.sourceLoc);
                }
            } catch (e) {
                if (!(e instanceof PSExitSignal)) throw e;
            }
        });

        // --- Массивы, строки, словари (get / put / length) ---
        this.defineOperator('array', () => {
            const len = Math.trunc(this.popType('number', 'array').value);
            if (len < 0) throw new PSError('rangecheck', 'array', '', this.currentToken?.sourceLoc);
            const arr = Array.from({ length: len }, () => new PSObject('null', null, false, null));
            this.push(new PSObject('array', arr, false, null));
        });

        this.defineOperator('length', () => {
            const obj = this.pop('length');
            if (obj.type === 'array' || obj.type === 'string') {
                this.push(new PSObject('number', obj.value.length, false, null));
            } else if (obj.type === 'dict') {
                this.push(new PSObject('number', obj.value.size, false, null));
            } else if (obj.type === 'name') {
                this.push(new PSObject('number', obj.value.length, false, null));
            } else {
                throw new PSError('typecheck', 'length', '', this.currentToken?.sourceLoc);
            }
        });

        this.defineOperator('get', () => {
            const indexOrKey = this.pop('get');
            const container = this.pop('get');

            if (container.type === 'array') {
                if (indexOrKey.type !== 'number') throw new PSError('typecheck', 'get', '', this.currentToken?.sourceLoc);
                const idx = Math.trunc(indexOrKey.value);
                if (idx < 0 || idx >= container.value.length) throw new PSError('rangecheck', 'get', '', this.currentToken?.sourceLoc);
                this.push(container.value[idx]);
            } else if (container.type === 'string') {
                if (indexOrKey.type !== 'number') throw new PSError('typecheck', 'get', '', this.currentToken?.sourceLoc);
                const idx = Math.trunc(indexOrKey.value);
                if (idx < 0 || idx >= container.value.length) throw new PSError('rangecheck', 'get', '', this.currentToken?.sourceLoc);
                this.push(new PSObject('number', container.value.charCodeAt(idx), false, null));
            } else if (container.type === 'dict') {
                const key = (indexOrKey.type === 'name' || indexOrKey.type === 'string') ? indexOrKey.value : String(indexOrKey.value);
                if (!container.value.has(key)) throw new PSError('undefined', 'get', key, this.currentToken?.sourceLoc);
                this.push(container.value.get(key));
            } else {
                throw new PSError('typecheck', 'get', '', this.currentToken?.sourceLoc);
            }
        });

        this.defineOperator('put', () => {
            const val = this.pop('put');
            const indexOrKey = this.pop('put');
            const container = this.pop('put');

            if (container.type === 'array') {
                if (indexOrKey.type !== 'number') throw new PSError('typecheck', 'put', '', this.currentToken?.sourceLoc);
                const idx = Math.trunc(indexOrKey.value);
                if (idx < 0 || idx >= container.value.length) throw new PSError('rangecheck', 'put', '', this.currentToken?.sourceLoc);
                container.value[idx] = val;
            } else if (container.type === 'string') {
                if (indexOrKey.type !== 'number' || val.type !== 'number') throw new PSError('typecheck', 'put', '', this.currentToken?.sourceLoc);
                const idx = Math.trunc(indexOrKey.value);
                if (idx < 0 || idx >= container.value.length) throw new PSError('rangecheck', 'put', '', this.currentToken?.sourceLoc);
                const ch = String.fromCharCode(Math.trunc(val.value) & 0xFF);
                container.value = container.value.slice(0, idx) + ch + container.value.slice(idx + 1);
            } else if (container.type === 'dict') {
                const key = (indexOrKey.type === 'name' || indexOrKey.type === 'string') ? indexOrKey.value : String(indexOrKey.value);
                container.value.set(key, val);
            } else {
                throw new PSError('typecheck', 'put', '', this.currentToken?.sourceLoc);
            }
        });

        // --- Базовая арифметика и сравнения (все результаты вычислений имеют sourceLoc = null) ---
        this.defineOperator('add', () => {
            const b = this.popType('number', 'add').value;
            const a = this.popType('number', 'add').value;
            this.push(new PSObject('number', a + b, false, null));
        });
        this.defineOperator('sub', () => {
            const b = this.popType('number', 'sub').value;
            const a = this.popType('number', 'sub').value;
            this.push(new PSObject('number', a - b, false, null));
        });
        this.defineOperator('mul', () => {
            const b = this.popType('number', 'mul').value;
            const a = this.popType('number', 'mul').value;
            this.push(new PSObject('number', a * b, false, null));
        });
        this.defineOperator('div', () => {
            const b = this.popType('number', 'div').value;
            const a = this.popType('number', 'div').value;
            if (b === 0) throw new PSError('undefinedresult', 'div', '', this.currentToken?.sourceLoc);
            this.push(new PSObject('number', a / b, false, null));
        });
        this.defineOperator('idiv', () => {
            const b = Math.trunc(this.popType('number', 'idiv').value);
            const a = Math.trunc(this.popType('number', 'idiv').value);
            if (b === 0) throw new PSError('undefinedresult', 'idiv', '', this.currentToken?.sourceLoc);
            this.push(new PSObject('number', Math.trunc(a / b), false, null));
        });
        this.defineOperator('mod', () => {
            const b = Math.trunc(this.popType('number', 'mod').value);
            const a = Math.trunc(this.popType('number', 'mod').value);
            if (b === 0) throw new PSError('undefinedresult', 'mod', '', this.currentToken?.sourceLoc);
            this.push(new PSObject('number', a % b, false, null));
        });
        this.defineOperator('neg', () => {
            const a = this.popType('number', 'neg').value;
            this.push(new PSObject('number', -a, false, null));
        });
        this.defineOperator('eq', () => {
            const b = this.pop('eq');
            const a = this.pop('eq');
            const isEqual = (a.type === b.type && a.value === b.value) ||
                ((a.type === 'name' || a.type === 'string') && (b.type === 'name' || b.type === 'string') && a.value === b.value);
            this.push(new PSObject('boolean', isEqual, false, null));
        });
        this.defineOperator('ne', () => {
            this.systemDict.get('eq').value.call(this);
            const res = this.pop('ne');
            this.push(new PSObject('boolean', !res.value, false, null));
        });
        this.defineOperator('lt', () => {
            const b = this.popType('number', 'lt').value;
            const a = this.popType('number', 'lt').value;
            this.push(new PSObject('boolean', a < b, false, null));
        });
        this.defineOperator('le', () => {
            const b = this.popType('number', 'le').value;
            const a = this.popType('number', 'le').value;
            this.push(new PSObject('boolean', a <= b, false, null));
        });
        this.defineOperator('gt', () => {
            const b = this.popType('number', 'gt').value;
            const a = this.popType('number', 'gt').value;
            this.push(new PSObject('boolean', a > b, false, null));
        });
        this.defineOperator('ge', () => {
            const b = this.popType('number', 'ge').value;
            const a = this.popType('number', 'ge').value;
            this.push(new PSObject('boolean', a >= b, false, null));
        });
    }
}

if (typeof module === 'object' && module.exports) {
    module.exports = {
        PostScriptVM,
        PSScanner,
        PSObject,
        PSError,
        PSExitSignal,
        PSStopSignal
    };
}
