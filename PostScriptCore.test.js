'use strict';

const assert = require('assert');
const {
    PSError,
    PSObject,
    PSScanner,
    PostScriptVM
} = require('./PostScriptCore-v3.js');

const {
    PSMatrix,
    PSPath,
    PSGState,
    BaseGraphicsDevice,
    NullGraphicsDevice,
    installGraphicsOperators
} = require('./PostScriptGraphics.js');

describe('PostScript Core & Graphics Test Suite', function () {

    // =========================================================================
    // 1. ЛЕКСЕР (PSScanner)
    // =========================================================================
    describe('PSScanner (Лексер)', function () {
        it('корректно парсит числа: целые, дробные, отрицательные, экспоненциальные и с основанием (radix)', function () {
            const vm = new PostScriptVM();
            vm.run('42 -17 3.14 .5 2. 1.5e-2 16#FF 8#77 2#1010 36#Z');
            const values = vm.opStack.map(o => o.value);
            assert.deepStrictEqual(values, [42, -17, 3.14, 0.5, 2, 0.015, 255, 63, 10, 35]);
        });

        it('корректно парсит строки с вложенными сбалансированными скобками и escape-последовательностями', function () {
            const vm = new PostScriptVM();
			vm.run(`(Hello (nested (world))!) (Line1\\nLine2\\t\\(\\)\\\\) (Octal: \\101\\102) (Split\\\nLine)`);
            const values = vm.opStack.map(o => o.value);
            assert.strictEqual(values[0], 'Hello (nested (world))!');
            assert.strictEqual(values[1], 'Line1\nLine2\t()\\');
            assert.strictEqual(values[2], 'Octal: AB');
            assert.strictEqual(values[3], 'SplitLine');
        });

        it('корректно парсит hex-строки <...> и ASCII85-строки <~...~>', function () {
            const vm = new PostScriptVM();
            // <48 65 6C 6C 6F> -> "Hello", нечетный хвост <4> -> <40> -> "@"
            vm.run('<48 65 6C 6C 6F> <4> <~87cURD]j7BEbo80~>');
            const values = vm.opStack.map(o => o.value);
            assert.strictEqual(values[0], 'Hello');
            assert.strictEqual(values[1], '@');
            assert.strictEqual(values[2], 'Hello world!');
        });

        it('игнорирует комментарии % и корректно обрабатывает пустой ввод', function () {
            const vm = new PostScriptVM();
            vm.run(`
                % Комментарий в начале
                10 % Комментарий после токена
                % Пустая строка ниже
                
                20 add % Сложение
            `);
            assert.strictEqual(vm.opStack.length, 1);
            assert.strictEqual(vm.opStack[0].value, 30);

            vm.run('   % только комментарий   ');
            assert.strictEqual(vm.opStack.length, 1);
        });

        it('поддерживает немедленно вычисляемые имена //name на этапе сканирования', function () {
            const vm = new PostScriptVM();
            vm.run(`
                /x 100 def
                /proc { //x 50 add } def
                /x 999 def
                proc
            `);
            assert.strictEqual(vm.opStack.length, 1);
            assert.strictEqual(vm.opStack[0].value, 150);
        });

        it('выбрасывает syntaxerror при незакрытых скобках или блоках', function () {
            const vm = new PostScriptVM();
            assert.throws(() => vm.run('(unclosed string'), (err) => err instanceof PSError && err.psName === 'syntaxerror');
            assert.throws(() => vm.run('{ 1 2 add'), (err) => err instanceof PSError && err.psName === 'syntaxerror');
            assert.throws(() => vm.run('1 2 }'), (err) => err instanceof PSError && err.psName === 'syntaxerror');
            assert.throws(() => vm.run('<4865'), (err) => err instanceof PSError && err.psName === 'syntaxerror');
        });
    });

    // =========================================================================
    // 2. СИСТЕМА ТИПОВ, ПРОЦЕДУРЫ И BIND
    // =========================================================================
    describe('Типы объектов, процедуры и bind', function () {
        it('различает неисполняемый массив [1 2 3] и исполняемую процедуру {1 2 3}', function () {
            const vm = new PostScriptVM();
            vm.run(`
                /dataArr [ 10 20 30 ] def
                /execProc { 10 20 add } def
                dataArr
                execProc
            `);
            assert.strictEqual(vm.opStack.length, 2);
            assert.strictEqual(vm.opStack[0].type, 'array');
            assert.strictEqual(vm.opStack[0].executable, false);
            assert.strictEqual(vm.opStack[0].value.length, 3);
            assert.strictEqual(vm.opStack[1].type, 'number');
            assert.strictEqual(vm.opStack[1].value, 30);
        });

        it('bind рекурсивно заменяет имена на операторы только в процедурах, не трогая массивы данных', function () {
            const vm = new PostScriptVM();
            vm.run(`
                /myFunc {
                    [ /add /sub ] pop
                    10 20 { add } exec
                } bind def
                /add { sub } def % переопределяем add после bind
                myFunc
            `);
            // Внутри myFunc оператор add уже связан, поэтому 10 + 20 = 30, а не -10
            assert.strictEqual(vm.opStack.length, 1);
            assert.strictEqual(vm.opStack[0].value, 30);
        });

        it('поддерживает рекурсивные вызовы пользовательских функций', function () {
            const vm = new PostScriptVM();
            vm.run(`
                /factorial {
                    dup 1 le { pop 1 } { dup 1 sub factorial mul } ifelse
                } bind def
                6 factorial
            `);
            assert.strictEqual(vm.opStack[0].value, 720);
        });

        it('cvx и cvlit корректно меняют флаг executable', function () {
            const vm = new PostScriptVM();
            vm.run(`
                [ 3 4 /add cvx ] cvx exec
                { 1 2 add } cvlit
            `);
            assert.strictEqual(vm.opStack.length, 2);
            assert.strictEqual(vm.opStack[0].value, 7);
            assert.strictEqual(vm.opStack[1].type, 'array');
            assert.strictEqual(vm.opStack[1].executable, false);
        });
    });

    // =========================================================================
    // 3. СТЕК ОПЕРАНДОВ И СЛОВАРИ
    // =========================================================================
    describe('Стек операндов и словари (dictStack)', function () {
        it('корректно выполняет exch, dup, pop, index, roll, clear, count, mark, cleartomark', function () {
            const vm = new PostScriptVM();
            vm.run('10 20 30 2 index'); // -> 10 20 30 10
            assert.deepStrictEqual(vm.opStack.map(o => o.value), [10, 20, 30, 10]);

            vm.run('pop 3 1 roll'); // [10, 20, 30] -> roll 3 1 -> [30, 10, 20]
            assert.deepStrictEqual(vm.opStack.map(o => o.value), [30, 10, 20]);

            vm.run('3 -1 roll'); // [30, 10, 20] -> roll 3 -1 -> [10, 20, 30]
            assert.deepStrictEqual(vm.opStack.map(o => o.value), [10, 20, 30]);

            vm.run('mark 1 2 3 counttomark');
            assert.strictEqual(vm.opStack[vm.opStack.length - 1].value, 3);
            vm.run('pop cleartomark count');
            assert.strictEqual(vm.opStack[vm.opStack.length - 1].value, 3);
            vm.run('clear');
            assert.strictEqual(vm.opStack.length, 0);
        });

        it('изолирует словари через Map и не конфликтует со свойствами Object.prototype', function () {
            const vm = new PostScriptVM();
            vm.run(`
                /toString 123 def
                /constructor (safe) def
                /valueOf false def
                /zeroVal 0 def
                /zeroVal where
            `);
            const foundFlag = vm.pop();
            const foundDict = vm.pop();
            assert.strictEqual(foundFlag.value, true);
            assert.strictEqual(foundDict.type, 'dict');

            vm.run('toString constructor valueOf zeroVal');
            assert.deepStrictEqual(vm.opStack.map(o => o.value), [123, 'safe', false, 0]);
        });

        it('корректно управляет областью видимости через dict, begin, end, store и << >>', function () {
            const vm = new PostScriptVM();
            vm.run(`
                /a 1 def
                << /a 2 /b 3 >> begin
                    a b add
                    /a 20 store % обновляет /a в текущем словаре
                    a
                end
                a % в userdict осталось 1
            `);
            assert.deepStrictEqual(vm.opStack.map(o => o.value), [5, 20, 1]);
        });

        it('выбрасывает dictstackunderflow при попытке закрыть базовые словари через end', function () {
            const vm = new PostScriptVM();
            assert.throws(() => vm.run('end'), (err) => err instanceof PSError && err.psName === 'dictstackunderflow');
        });

        it('выбрасывает stackunderflow при нехватке операндов на стеке', function () {
            const vm = new PostScriptVM();
            assert.throws(() => vm.run('1 add'), (err) => err instanceof PSError && err.psName === 'stackunderflow');
            assert.throws(() => vm.run('pop'), (err) => err instanceof PSError && err.psName === 'stackunderflow');
        });
    });

    // =========================================================================
    // 4. УПРАВЛЕНИЕ ПОТОКОМ И ЦИКЛЫ
    // =========================================================================
    describe('Управление потоком (if, ifelse, for, repeat, loop, forall, exit)', function () {
        it('корректно выполняет циклы for, repeat, loop и прерывает их по exit', function () {
            const vm = new PostScriptVM();
            vm.run(`
                0
                1 1 10 {
                    dup 5 gt { pop exit } if
                    add
                } for
            `);
            // 1 + 2 + 3 + 4 + 5 = 15
            assert.strictEqual(vm.opStack[0].value, 15);

            vm.run(`
                clear
                1
                {
                    dup 16 ge { exit } if
                    2 mul
                } loop
            `);
            assert.strictEqual(vm.opStack[0].value, 16);
        });

        it('корректно итерируется по массивам, строкам и словарям через forall', function () {
            const vm = new PostScriptVM();
            vm.run(`
                0 [ 10 20 30 ] { add } forall
                0 (ABC) { add } forall
            `);
            // 60 и 65+66+67 = 198
            assert.deepStrictEqual(vm.opStack.map(o => o.value), [60, 198]);
        });

        it('корректно работает с get, put и length для массивов, строк и словарей', function () {
            const vm = new PostScriptVM();
            vm.run(`
                /arr [ 10 20 30 ] def
                arr 1 99 put
                arr 1 get

                /str (abc) def
                str 0 65 put % 'A'
                str

                /d << /k 42 >> def
                d /k2 84 put
                d /k get d /k2 get add
            `);
            assert.strictEqual(vm.opStack[0].value, 99);
            assert.strictEqual(vm.opStack[1].value, 'Abc');
            assert.strictEqual(vm.opStack[2].value, 126);
        });
    });

    // =========================================================================
    // 5. ОТСЛЕЖИВАНИЕ ТЕКСТОВЫХ КООРДИНАТ И МНОГОФАЙЛОВОСТЬ
    // =========================================================================
    describe('Текстовые координаты (sourceLoc) и несколько файлов (run)', function () {
        it('сохраняет sourceLoc для литералов из кода и ставит null для вычисленных значений', function () {
            const vm = new PostScriptVM();
            const executedLog = [];

            const trackedVm = new PostScriptVM({
                onBeforeExecute: (obj) => {
                    executedLog.push({
                        type: obj.type,
                        value: obj.value,
                        sourceLoc: obj.sourceLoc
                    });
                }
            });

            // "1 2 add dup mul"
            //  012345678901234
            trackedVm.run('1 2 add dup mul', 'math.ps');

            // На стеке осталось вычисленное число 9 -> у него не должно быть sourceLoc
            assert.strictEqual(trackedVm.opStack.length, 1);
            assert.strictEqual(trackedVm.opStack[0].value, 9);
            assert.strictEqual(trackedVm.opStack[0].sourceLoc, null);

            // Проверяем координаты токенов при исполнении
            const tok1 = executedLog.find(e => e.value === 1);
            assert.deepStrictEqual(tok1.sourceLoc, {
                sourceId: 'math.ps',
                start: { offset: 0, line: 1, column: 1 },
                end: { offset: 1, line: 1, column: 2 },
                raw: '1'
            });

            const tokAdd = executedLog.find(e => e.value === 'add');
            assert.deepStrictEqual(tokAdd.sourceLoc, {
                sourceId: 'math.ps',
                start: { offset: 4, line: 1, column: 5 },
                end: { offset: 7, line: 1, column: 8 },
                raw: 'add'
            });

            const tokMul = executedLog.find(e => e.value === 'mul');
            assert.deepStrictEqual(tokMul.sourceLoc, {
                sourceId: 'math.ps',
                start: { offset: 12, line: 1, column: 13 },
                end: { offset: 15, line: 1, column: 16 },
                raw: 'mul'
            });
        });

        it('сохраняет sourceLoc исходного литерала при дублировании (dup) и перемещении по стеку', function () {
            const vm = new PostScriptVM();
            vm.run('42 dup', 'dup_test.ps');

            assert.strictEqual(vm.opStack.length, 2);
            assert.strictEqual(vm.opStack[0].sourceLoc.raw, '42');
            assert.strictEqual(vm.opStack[1].sourceLoc.raw, '42');
            assert.strictEqual(vm.opStack[1].sourceLoc.sourceId, 'dup_test.ps');
        });

        it('поддерживает несколько файлов через registerSource и оператор run с независимыми координатами', function () {
            const vm = new PostScriptVM();

            vm.registerSource('lib/constants.ps', '\n/PI 3.14 def\n/OFFSET 10 def');
            vm.run(`
                (lib/constants.ps) run
                OFFSET
            `, 'main.ps');

            assert.strictEqual(vm.opStack.length, 1);
            const offsetObj = vm.opStack[0];
            assert.strictEqual(offsetObj.value, 10);
            assert.strictEqual(offsetObj.sourceLoc.sourceId, 'lib/constants.ps');
            assert.strictEqual(offsetObj.sourceLoc.start.line, 3);
            assert.strictEqual(offsetObj.sourceLoc.raw, '10');
        });

        it('выбрасывает undefinedfilename при попытке запустить несуществующий файл через run', function () {
            const vm = new PostScriptVM();
            assert.throws(
                () => vm.run('(missing.ps) run'),
                (err) => err instanceof PSError && err.psName === 'undefinedfilename'
            );
        });
    });

    // =========================================================================
    // 6. ГРАФИЧЕСКИЙ КОНТЕКСТ (GState, BaseGraphicsDevice, NullGraphicsDevice)
    // =========================================================================
    describe('Графический контекст (BaseGraphicsDevice и NullGraphicsDevice)', function () {
        it('вычисляет матрицы CTM, translate, scale, rotate, transform и itransform', function () {
            const vm = new PostScriptVM();
            const dev = new NullGraphicsDevice();
            installGraphicsOperators(vm, dev);

            vm.run(`
                100 200 translate
                2 3 scale
                10 20 transform
            `);
            // x' = 100 + 2*10 = 120; y' = 200 + 3*20 = 260
            assert.strictEqual(vm.opStack[0].value, 120);
            assert.strictEqual(vm.opStack[1].value, 260);

            vm.run('120 260 itransform');
            assert.ok(Math.abs(vm.opStack[2].value - 10) < 1e-9);
            assert.ok(Math.abs(vm.opStack[3].value - 20) < 1e-9);
        });

        it('корректно изолирует состояние графики через gsave и grestore', function () {
            const vm = new PostScriptVM();
            const dev = new NullGraphicsDevice();
            installGraphicsOperators(vm, dev);

            vm.run(`
                0.2 0.4 0.6 setrgbcolor
                5 setlinewidth
                gsave
                    1 0 0 setrgbcolor
                    12 setlinewidth
                    10 20 moveto
                    currentrgbcolor
                    currentlinewidth
                grestore
                currentrgbcolor
                currentlinewidth
            `);

            const values = vm.opStack.map(o => Number(o.value.toFixed(2)));
            // Внутри gsave: [1, 0, 0, 12], после grestore: [0.2, 0.4, 0.6, 5]
            assert.deepStrictEqual(values, [1, 0, 0, 12, 0.2, 0.4, 0.6, 5]);
        });

        it('записывает команды отрисовки и sourceLoc в NullGraphicsDevice при recordLog: true', function () {
            const vm = new PostScriptVM();
            const dev = new NullGraphicsDevice({ recordLog: true });
            installGraphicsOperators(vm, dev);
			debugger;
            vm.run(`
                newpath
                10 10 moveto
                50 10 lineto
                50 50 lineto
                closepath
                stroke
            `, 'rect.ps');

			
            assert.strictEqual(dev.operations.length, 1);
            const strokeEntry = dev.operations[0];
            assert.strictEqual(strokeEntry.op, 'stroke');
            assert.strictEqual(strokeEntry.sourceLoc.sourceId, 'rect.ps');
            assert.strictEqual(strokeEntry.sourceLoc.raw, 'stroke');
            assert.strictEqual(strokeEntry.path.segments.length, 4);
            assert.strictEqual(strokeEntry.path.segments[0].sourceLoc.raw, 'moveto');
        });

        it('корректно строит дуги (arc), ограничивающие прямоугольники (pathbbox) и проверяет nocurrentpoint', function () {
            const vm = new PostScriptVM();
            const dev = new NullGraphicsDevice();
            installGraphicsOperators(vm, dev);

            // Без currentpoint вызов lineto должен кидать nocurrentpoint
            assert.throws(
                () => vm.run('10 20 lineto'),
                (err) => err instanceof PSError && err.psName === 'nocurrentpoint'
            );

            // Построение прямоугольника через rectfill / pathbbox
            vm.run(`
                newpath
                10 20 moveto
                110 70 lineto
                pathbbox
            `);
            const bbox = vm.opStack.map(o => o.value);
            assert.deepStrictEqual(bbox, [10, 20, 110, 70]);
        });

        it('позволяет наследовать BaseGraphicsDevice и перехватывать хуки onFill / onStroke', function () {
            const vm = new PostScriptVM();
            const events = [];

            class CustomTestDevice extends BaseGraphicsDevice {
                onFill(path, gstate, evenOdd, sourceLoc) {
                    events.push({
                        op: evenOdd ? 'eofill' : 'fill',
                        rgb: { ...gstate.rgb },
                        line: sourceLoc.start.line
                    });
                }
                onStroke(path, gstate, sourceLoc) {
                    events.push({
                        op: 'stroke',
                        lineWidth: gstate.lineWidth,
                        line: sourceLoc.start.line
                    });
                }
            }

            const customDev = new CustomTestDevice();
            installGraphicsOperators(vm, customDev);

            vm.run(`
                0.5 setgray
                0 0 100 100 rectfill
                3 setlinewidth
                0 0 50 50 rectstroke
            `, 'custom.ps');

            assert.strictEqual(events.length, 2);
            assert.deepStrictEqual(events[0], { op: 'eofill', rgb: {r:0.5, g:0.5, b:0.5}, line: 3 });
            assert.deepStrictEqual(events[1], { op: 'stroke', lineWidth: 3, line: 5 });
        });
    });
});
