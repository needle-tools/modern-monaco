import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import ts from 'typescript';
import {readFileSync} from 'node:fs';

const require = createRequire(import.meta.url);
const artifact = process.env.NEEDLE_MONACO_DIST === '1' ? 'dist' : 'src';
const extension = artifact === 'dist' ? 'mjs' : 'ts';
const bundled = build({
    entryPoints: [fileURLToPath(new URL(`../${artifact}/lsp/typescript/worker.${extension}`, import.meta.url))],
    bundle: true, write: false, platform: 'node', format: 'cjs', external: ['typescript'],
    plugins: [{ name: 'worker-host', setup(builder) {
        builder.onResolve({ filter: /(?:editor-worker|libs)\.(?:m?js)$/ }, args => ({ path: args.path, namespace: 'worker-host' }));
        builder.onLoad({ filter: /.*/, namespace: 'worker-host' }, args => ({
            contents: /libs\.(?:m?js)$/.test(args.path) ? 'export default {}' : 'export function initializeWorker() {}',
        }));
    } }],
}).then(result => {
    const module = { exports: {} };
    new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, module, module.exports);
    return module.exports.TypeScriptWorker;
});

const mirror = (uri, source = 'export const value = 1;') => ({
    uri: { toString: () => uri }, _versionId: 1, get version() { return this._versionId; }, getValue: () => source,
});
const options = { allowJs: true, noLib: true, strict: true, module: 'esnext', moduleResolution: 'bundler' };

test('an API query does not load declarations belonging to unrelated open project models', async () => {
    const Worker = await bundled;
    const query = 'file:///__needle_api_query_1.ts';
    const root = 'file:///needle-package-types/isolated-api/';
    const target = root + 'target.d.ts';
    const unrelated = root + 'unrelated.d.ts';
    const models = [mirror(query, 'import * as api from "fixture";'),
        mirror('file:///project/main.ts', 'import { Other } from "other"; export const value: Other = {};')];
    const reads = [];
    let signalUnrelatedRead;
    const unrelatedRead = new Promise(resolve => { signalUnrelatedRead = resolve; });
    let releaseUnrelated;
    const pendingUnrelated = new Promise(resolve => { releaseUnrelated = resolve; });
    const worker = new Worker({getMirrorModels: () => models, host: {
        readFile: async uri => {
            reads.push(uri);
            if (uri === target) return 'export declare class Probe { value: number; }';
            if (uri === unrelated) {
                signalUnrelatedRead('unrelated read');
                await pendingUnrelated;
                return 'export interface Other {}';
            }
        },
        refreshDiagnostics: async () => {},
    }}, {fs: [new URL(target).pathname, new URL(unrelated).pathname], compilerOptions: options,
        types: {}, importMap: {$baseURL: 'file:///', imports: {other: unrelated}, scopes: {}}});
    const result = worker.queryNeedleApiSymbols(query, {symbol: 'Probe.value'}, {fixture: target});
    try {
        assert.equal(await Promise.race([result.then(() => 'resolved'), unrelatedRead]), 'resolved');
        assert.equal((await result).type, 'number');
        assert.deepEqual(reads, [target]);
    } finally {
        releaseUnrelated();
        await result;
    }
});

test('canceling an API query releases its scope without waiting for its declaration read', async () => {
    const Worker = await bundled;
    const root = 'file:///needle-package-types/cancel-api/';
    const blocked = root + 'blocked.d.ts';
    const ready = root + 'ready.d.ts';
    const first = 'file:///api-canceled.ts', second = 'file:///api-ready.ts';
    const models = [first, second].map(uri => mirror(uri, 'import * as api from "fixture";'));
    let started, release;
    const reading = new Promise(resolve => { started = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    const worker = new Worker({getMirrorModels: () => models, host: {
        readFile: async uri => {
            if (uri === blocked) { started(); await pending; }
            return 'export declare class Probe { value: number; }';
        }, refreshDiagnostics: async () => {},
    }}, {fs: [new URL(blocked).pathname, new URL(ready).pathname], compilerOptions: options,
        types: {}, importMap: {$baseURL: 'file:///', imports: {}, scopes: {}}});
    const canceled = worker.queryNeedleApiSymbols(first, {symbol: 'Probe.value'}, {fixture: blocked});
    const rejection = assert.rejects(canceled, /canceled/i);
    try {
        await reading;
        worker.cancelNeedleApiQuery(first);
        await rejection;
        assert.equal((await worker.queryNeedleApiSymbols(second, {symbol: 'Probe.value'}, {fixture: ready})).type, 'number');
        assert.equal((await worker.doValidation(first)).some(diagnostic => diagnostic.code === 2307), true);
    } finally { release(); }
});

test('concurrent API queries share a pending dependency and complete independent queries', async () => {
    const Worker = await bundled;
    const root = 'file:///needle-package-types/concurrent-api/';
    const shared = root + 'shared.d.ts', independent = root + 'independent.d.ts';
    const uris = ['file:///api-first.ts', 'file:///api-second.ts', 'file:///api-independent.ts'];
    const models = uris.map(uri => mirror(uri, 'import * as api from "fixture";'));
    const reads = [];
    let started, release;
    const reading = new Promise(resolve => { started = resolve; });
    const pending = new Promise(resolve => { release = resolve; });
    const worker = new Worker({getMirrorModels: () => models, host: {
        readFile: async uri => {
            reads.push(uri);
            if (uri === shared) { started(); await pending; }
            return `export declare class Probe { value: ${uri === shared ? 'string' : 'number'}; }`;
        }, refreshDiagnostics: async () => {},
    }}, {fs: [new URL(shared).pathname, new URL(independent).pathname], compilerOptions: options,
        types: {}, importMap: {$baseURL: 'file:///', imports: {}, scopes: {}}});
    const query = (uri, fixture) => worker.queryNeedleApiSymbols(uri, {symbol: 'Probe.value'}, {fixture});
    const first = query(uris[0], shared);
    await reading;
    const second = query(uris[1], shared);
    try {
        assert.equal((await query(uris[2], independent)).type, 'number');
    } finally { release(); }
    assert.deepEqual((await Promise.all([first, second])).map(result => result.type), ['string', 'string']);
    assert.equal(reads.filter(uri => uri === shared).length, 1);
});

test('auto-imports use the bare package alias for a versioned CDN module', async () => {
    const Worker = await bundled;
    const url = 'https://esm.sh/@needle-tools/engine@6.0.0-canary.test';
    const uri = 'file:///project/main.ts';
    const code = 'export class Rotate extends Behav';
    const models = [mirror(uri, code), mirror('file:///runtime.d.ts',
        `declare module "${url}" { export class Behaviour {} }`)];
    const worker = new Worker({getMirrorModels: () => models, host: {}}, {
        fs: [], compilerOptions: options, types: {},
        importMap: {$baseURL: 'file:///', imports: {'@needle-tools/engine': url}, scopes: {}},
    });
    const completion = await worker.doComplete(uri, {line: 0, character: code.length});
    const suggestion = completion.items.find(item => item.label === 'Behaviour');
    assert.ok(suggestion);
    const detail = await worker.doResolveCompletionItem(suggestion);
    assert.match(detail.additionalTextEdits[0].newText, /from ["']@needle-tools\/engine["']/);
});

test('completing a class imports it from the project package name', async () => {
    const Worker = await bundled;
    const main = 'file:///project/main.ts';
    const specifier = '@needle-tools/engine';
    const entry = 'file:///needle-package-types/engine/index.d.ts';
    const code = 'export class Rotate extends Behav';
    const models = [mirror(main, code), mirror(entry, 'export declare class Behaviour {}'),
        mirror('file:///project/other.ts', 'import { Behaviour } from "@needle-tools/engine"; export { Behaviour as Other };')];
    const worker = new Worker({getMirrorModels: () => models, host: {
        readFile: async uri => models.find(model => model.uri.toString() === uri)?.getValue(),
        refreshDiagnostics: async () => {},
    }},
        {fs: models.map(model => new URL(model.uri.toString()).pathname), compilerOptions: options,
            types: {}, importMap: {$baseURL: 'file:///', imports: {[specifier]: entry}, scopes: {}}});
    await worker.validateNeedleProject([models[2].uri.toString()], {[specifier]: entry}, 1000);
    const completions = await worker.doComplete(main, {line: 0, character: code.length});
    const suggestion = completions?.items.find(item => item.label === 'Behaviour');
    assert.ok(suggestion, 'Behaviour auto-import');
    const details = await worker.doResolveCompletionItem(suggestion);
    assert.match(details.additionalTextEdits[0].newText, /from ["']@needle-tools\/engine["']/);
});

test('installed declarations resolve through workspace text without opening editor models', async () => {
    const Worker = await bundled;
    const main = 'file:///project/main.ts';
    const root = 'file:///needle-package-types/fixture/';
    const files = new Map([
        [root + 'index.d.ts', 'export type { FitOptions } from "./options.js";'],
        [root + 'options.d.ts', 'export interface FitOptions { padding: number; }'],
    ]);
    const models = [mirror(main, 'import type { FitOptions } from "fixture"; export const options: FitOptions = { padding: "wrong" };')];
    const reads = [];
    const worker = new Worker({getMirrorModels: () => models, host: {
        readFile: async uri => { reads.push(uri); return files.get(uri); },
        openModel: async uri => { throw new Error('Unexpected editor model: ' + uri); },
        refreshDiagnostics: async () => {},
    }}, {fs: ['/project/main.ts', ...[...files.keys()].map(uri => new URL(uri).pathname)], compilerOptions: options,
        types: {}, importMap: {$baseURL: 'file:///', imports: {}, scopes: {}}});
    const result = await worker.validateNeedleProject([main], {fixture: root + 'index.d.ts'}, 1000);
    assert.deepEqual(result.map(entry => entry.diagnostic.code), [2322]);
    assert.deepEqual(reads, [...files.keys()]);
});

test('API queries prefetch deep installed declaration graphs before type checking', async () => {
    const Worker = await bundled;
    const query = 'file:///query.ts';
    const root = 'file:///needle-package-types/deep-api/';
    const files = new Map(Array.from({length: 40}, (_, index) => [
        root + `layer${index}.d.ts`,
        index === 39 ? 'export declare class Probe { value: string; }' : `export { Probe } from "./layer${index + 1}.js";`,
    ]));
    const reads = [];
    const worker = new Worker({getMirrorModels: () => [mirror(query, 'import * as api from "fixture";')], host: {
        readFile: async uri => { reads.push(uri); return files.get(uri); },
        openModel: async uri => { throw new Error('Unexpected editor model: ' + uri); },
        refreshDiagnostics: async () => {},
    }}, {fs: ['/query.ts', ...[...files.keys()].map(uri => new URL(uri).pathname)], compilerOptions: options,
        types: {}, importMap: {$baseURL: 'file:///', imports: {}, scopes: {}}});
    const result = await worker.queryNeedleApiSymbols(query, {symbol: 'Probe.value'}, {fixture: root + 'layer0.d.ts'});
    assert.equal(result.status, 'resolved');
    assert.equal(result.type, 'string');
    assert.equal(reads.length, 40);
});

test('isolated API queries retain declaration reference files', async () => {
    const Worker = await bundled;
    const query = 'file:///reference-api.ts';
    const root = 'file:///needle-package-types/reference-api/';
    const files = new Map([
        [root + 'index.d.ts', '/// <reference path="./globals.d.ts" />\nexport declare class Probe { value: ReferenceValue; }'],
        [root + 'globals.d.ts', 'type ReferenceValue = number;'],
    ]);
    const worker = new Worker({getMirrorModels: () => [mirror(query, 'import * as api from "fixture";')], host: {
        readFile: async uri => files.get(uri), refreshDiagnostics: async () => {},
    }}, {fs: [...files.keys()].map(uri => new URL(uri).pathname), compilerOptions: options,
        types: {}, importMap: {$baseURL: 'file:///', imports: {}, scopes: {}}});
    assert.equal((await worker.queryNeedleApiSymbols(query, {symbol: 'Probe.value'}, {fixture: root + 'index.d.ts'})).type, 'number');
});

test('API queries prefetch deep remote declaration graphs through the normal CDN resolver', async () => {
    const Worker = await bundled;
    const query = 'file:///remote-query.ts';
    const root = 'https://types.test/deep-api/';
    const files = new Map(Array.from({length: 40}, (_, index) => [
        root + `layer${index}.d.ts`,
        index === 39 ? 'export declare class Probe { value: string; }' : `export { Probe } from "./layer${index + 1}.d.ts";`,
    ]));
    const originalFetch = globalThis.fetch;
    const reads = [];
    globalThis.fetch = async input => {
        const url = String(input);
        reads.push(url);
        const source = files.get(url);
        assert.notEqual(source, undefined, 'Unexpected CDN request: ' + url);
        const response = new Response(source, {headers: {'content-type': 'application/typescript'}});
        Object.defineProperty(response, 'url', {value: url});
        return response;
    };
    try {
        const worker = new Worker({getMirrorModels: () => [mirror(query, 'import * as api from "fixture";')], host: {
            refreshDiagnostics: async () => {},
        }}, {compilerOptions: options, types: {}, importMap: {$baseURL: 'file:///', imports: {}, scopes: {}}});
        const result = await worker.queryNeedleApiSymbols(query, {symbol: 'Probe.value'}, {fixture: root + 'layer0.d.ts'});
        assert.equal(result.status, 'resolved');
        assert.equal(result.type, 'string');
        assert.equal(reads.length, 40);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('warm API queries do not invalidate the installed declaration program', async () => {
    const Worker = await bundled;
    const query = 'file:///warm-api-query.ts';
    const root = 'file:///needle-package-types/warm-api/';
    const files = new Map([
        [root + 'first.d.ts', 'export declare class Probe { value: string; }'],
        [root + 'second.d.ts', 'export declare class Probe { value: number; }'],
    ]);
    const worker = new Worker({getMirrorModels: () => [mirror(query, 'import * as api from "fixture";')], host: {
        readFile: async uri => files.get(uri), refreshDiagnostics: async () => {},
    }}, {fs: ['/warm-api-query.ts', ...[...files.keys()].map(uri => new URL(uri).pathname)], compilerOptions: options,
        types: {}, importMap: {$baseURL: 'file:///', imports: {}, scopes: {}}});
    const first = {fixture: root + 'first.d.ts'};
    const second = {fixture: root + 'second.d.ts'};
    assert.equal((await worker.queryNeedleApiSymbols(query, {symbol: 'Probe.value'}, first)).type, 'string');
    assert.equal((await worker.queryNeedleApiSymbols(query, {symbol: 'Probe.value'}, second)).type, 'number');
    const version = worker.getScriptVersion(root + 'first.d.ts');
    assert.equal((await worker.queryNeedleApiSymbols(query, {symbol: 'Probe.value'}, first)).type, 'string');
    assert.equal(worker.getScriptVersion(root + 'first.d.ts'), version);
});

const hostSetup = build({
    entryPoints: [fileURLToPath(new URL(`../${artifact}/lsp/typescript/setup.${extension}`, import.meta.url))],
    bundle: true, write: false, platform: 'node', format: 'cjs',
    define: {'import.meta.url': JSON.stringify(import.meta.url)},
    plugins: [{name: 'language-host', setup(builder) {
        builder.onLoad({filter: /typescript[/\\]setup\.(?:ts|mjs)$/}, args => ({
            contents: readFileSync(args.path, 'utf8') + '\nexport {createWorker};', loader: extension === 'ts' ? 'ts' : 'js',
        }));
        builder.onResolve({filter: /(?:client|cache)\.(?:m?js)$/}, args => ({path: args.path, namespace: 'language-host'}));
        builder.onLoad({filter: /.*/, namespace: 'language-host'}, args => ({contents: /cache\.(?:m?js)$/.test(args.path)
            ? 'export const cache = {fetch() {throw new Error("Unexpected network request");}};'
            : 'export async function walkFS() {return ["/project/main.ts", "/project/postfx.controls.json"];} export function init() {} export function registerBasicFeatures() {} export function registerAutoComplete() {} export function registerSignatureHelp() {} export function registerCodeAction() {}',
        }));
    }}],
}).then(result => {
    const module = {exports: {}};
    new Function('require', 'module', 'exports', result.outputFiles[0].text)(require, module, module.exports);
    return module.exports.createWorker;
});

test('JSON imports opened by the language host are synchronized before project validation continues', async () => {
    const Worker = await bundled, createWorker = await hostSetup;
    const main = 'file:///project/main.ts', json = 'file:///project/postfx.controls.json';
    const models = [mirror(main, 'import settings from "./postfx.controls.json"; export const wrong: string = settings.samples;')];
    const opened = new Map();
    let data, languageWorker;
    const notFound = () => Object.assign(new Error('Not found'), {FS_ERROR: 'NOT_FOUND'});
    const workspace = {
        fs: {readTextFile: async path => {
            if (path === 'tsconfig.json') return JSON.stringify({compilerOptions: {...options, resolveJsonModule: true, allowSyntheticDefaultImports: true}});
            throw notFound();
        }, watch: () => () => {}},
        _openTextDocument: async uri => {opened.set(uri, mirror(uri, '{"samples": 16}'));},
    };
    const facade = {
        withSyncedResources: async uris => {
            for (const uri of uris) if (!models.some(model => model.uri.toString() === uri.toString())) models.push(opened.get(uri.toString()));
            return languageWorker;
        },
    };
    const monaco = {
        Uri: {parse: uri => ({toString: () => uri})},
        editor: {addCommand() {}, getModel: () => undefined, createWebWorker: ({host}) => {
            languageWorker = new Worker({getMirrorModels: () => models, host}, data);
            return facade;
        }},
    };
    await createWorker(monaco, workspace, {}, undefined, () => ({postMessage: value => {data = value;}}));
    const result = await languageWorker.validateNeedleProject([main], {}, 100);
    assert.ok(models.some(model => model.uri.toString() === json));
    assert.deepEqual(result.map(entry => entry.diagnostic.code), [2322]);
});

test('missing JSON imports return a source diagnostic rather than waiting for a model', async () => {
    const Worker = await bundled, main = 'file:///project/main.ts';
    const models = [mirror(main, 'import settings from "./missing.json"; export const value = settings.samples;')];
    const worker = new Worker({getMirrorModels: () => models, host: {openModel: async () => false, refreshDiagnostics: async () => {}}}, {
        fs: ['/project/main.ts'], compilerOptions: {...options, resolveJsonModule: true, allowSyntheticDefaultImports: true}, types: {},
        importMap: {$baseURL: 'file:///', imports: {}, scopes: {}},
    });
    assert.deepEqual((await worker.validateNeedleProject([main], {}, 100)).map(entry => entry.diagnostic.code), [2307]);
});

test('project validation follows a finite declaration chain deeper than sixteen layers', async () => {
    const Worker = await bundled, main = 'file:///project/main.ts';
    const sources = new Map(Array.from({length: 80}, (_, i) => [`file:///project/layer${i}.d.ts`,
        i === 79 ? 'export declare const value: number;' : `export {value} from "./layer${i + 1}.js";`]));
    const models = [mirror(main, 'import {value} from "./layer0.js"; export const wrong: string = value;')];
    const worker = new Worker({getMirrorModels: () => models, host: {
        openModel: async uri => {
            if (!sources.has(uri)) return false;
            models.push(mirror(uri, sources.get(uri)));
            return true;
        }, refreshDiagnostics: async () => {},
    }}, {fs: ['/project/main.ts', ...[...sources.keys()].map(uri => new URL(uri).pathname)],
        compilerOptions: options, types: {}, importMap: {$baseURL: 'file:///', imports: {}, scopes: {}}});
    const result = await worker.validateNeedleProject([main], {});
    assert.equal(models.length, 81);
    assert.deepEqual(result.map(entry => entry.diagnostic.code), [2322]);
});

test('a stalled declaration reports its URL and releases the validation queue', {timeout: 3000}, async () => {
    const Worker = await bundled, main = 'file:///project/main.ts', dependency = 'file:///project/pending.ts';
    const ready = 'file:///project/ready.ts';
    const models = [mirror(main, 'import {value as early} from "./ready.js"; import {value} from "./pending.js"; export {value, early};')];
    let finish;
    const worker = new Worker({getMirrorModels: () => models, host: {
        openModel: uri => {
            if (uri === ready) {models.push(mirror(ready)); return Promise.resolve(true);}
            return new Promise(resolve => {finish = resolve;});
        }, refreshDiagnostics: async () => {},
    }}, {fs: ['/project/main.ts', '/project/pending.ts', '/project/ready.ts'], compilerOptions: options, types: {},
        importMap: {$baseURL: 'file:///', imports: {}, scopes: {}}});
    try {
        await assert.rejects(worker.validateNeedleProject([main], {}, 20), error =>
            /timed out/i.test(error.message) && error.message.includes(dependency) && !error.message.includes(ready));
    } finally {
        models.push(mirror(dependency));
        finish?.(true);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(await worker.validateNeedleProject([main], {}), []);
});

test('immediately fulfilled opens cannot bypass the declaration deadline', async t => {
    const Worker = await bundled, main = 'file:///project/main.ts';
    const models = [mirror(main, 'import {value} from "./pending.js"; export {value};')];
    let now = 0, calls = 0;
    t.mock.method(Date, 'now', () => now);
    const worker = new Worker({getMirrorModels: () => models, host: {
        openModel: async () => {
            now += 10;
            if (++calls > 20) throw new Error('fixture safety stop');
            return true;
        }, refreshDiagnostics: async () => {},
    }}, {fs: ['/project/main.ts', '/project/pending.ts'], compilerOptions: options, types: {},
        importMap: {$baseURL: 'file:///', imports: {}, scopes: {}}});
    await assert.rejects(worker.validateNeedleProject([main], {}, 20), /Project declaration loading timed out/);
});

test('project validation settles unopened imports and catches the report normalView call error', async () => {
    const Worker=await bundled;
    const uri='file:///project/main.ts';
    const models=[mirror(uri,'import { normalView } from "./normal.js"; normalView();'),
        mirror('file:///lib.es5.d.ts',readFileSync(require.resolve('typescript/lib/lib.es5.d.ts'),'utf8'))];
    const worker=new Worker({getMirrorModels:()=>models,host:{
        openModel:async path=>{if(path!=='file:///project/normal.ts')return false;models.push(mirror(path,'export const normalView = { isNode: true };'));return true;},
        refreshDiagnostics:async()=>{},
    }},{fs:['/project/main.ts','/project/normal.ts'],compilerOptions:options,types:{},importMap:{$baseURL:'file:///',imports:{},scopes:{}}});
    const result=await worker.validateNeedleProject([uri],{});
    assert.deepEqual(worker.getNeedleProjectImports([uri]),['./normal.js']);
    assert.equal(result.length,1);
    assert.equal(result[0].uri,uri);
    assert.equal(result[0].diagnostic.code,2349);
    assert.match(result[0].diagnostic.message,/not callable/);
});

test('local imports use TypeScript extension substitution and source precedence', async () => {
    const Worker = await bundled;
    for (const [specifier, sources, expected] of [
        ['./progressive.js', ['progressive.ts'], 'progressive.ts'],
        ['./progressive.js', ['progressive.js', 'progressive.ts'], 'progressive.ts'],
        ['./progressive.mjs', ['progressive.mts'], 'progressive.mts'],
        ['./progressive.cjs', ['progressive.cts'], 'progressive.cts'],
        ['./progressive', ['progressive.ts'], 'progressive.ts'],
        ['./loaders', ['loaders/index.ts'], 'loaders/index.ts'],
        ['./actual.js', ['actual.js'], 'actual.js'],
    ]) {
        const models = sources.map(path => mirror('file:///project/' + path));
        const worker = new Worker({ getMirrorModels: () => models, host: {} }, {
            compilerOptions: options, types: {}, importMap: { $baseURL: 'file:///', imports: {}, scopes: {} },
        });
        const result = worker.resolveModuleNameLiterals([ts.factory.createStringLiteral(specifier)],
            'file:///project/bootstrap.ts', undefined, {}, undefined, undefined);
        assert.equal(result[0].resolvedModule?.resolvedFileName, 'file:///project/' + expected, specifier);
    }
});

test('a .js import opens the unopened TypeScript workspace file and retains type checking', async () => {
    const Worker = await bundled;
    const uri = 'file:///project/bootstrap.ts';
    const models = [mirror(uri, 'import { value } from "./progressive.js"; export const result: number = value;')];
    const opened = [];
    const worker = new Worker({ getMirrorModels: () => models, host: {
        openModel: async path => {
            opened.push(path);
            if (path !== 'file:///project/progressive.ts') return false;
            models.push(mirror(path, 'export const value = "wrong type";'));
            return true;
        },
        refreshDiagnostics: async () => {},
    } }, { fs: ['/project/bootstrap.ts', '/project/progressive.ts'], compilerOptions: options, types: {},
        importMap: { $baseURL: 'file:///', imports: {}, scopes: {} } });
    await worker.doValidation(uri);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(opened, ['file:///project/progressive.ts']);
    assert.deepEqual((await worker.doValidation(uri)).map(d => d.code), [2322]);
});

test('local import-map targets honor compiler moduleSuffixes', async () => {
    const Worker = await bundled;
    const worker = new Worker({ getMirrorModels: () => [
        mirror('file:///project/progressive.ts'), mirror('file:///project/progressive.browser.ts'),
    ], host: {} }, {
        compilerOptions: { ...options, moduleSuffixes: ['.browser', ''] }, types: {},
        importMap: { $baseURL: 'file:///', imports: { 'project/': 'file:///project/' }, scopes: {} },
    });
    const result = worker.resolveModuleNameLiterals([ts.factory.createStringLiteral('project/progressive.js')],
        'file:///project/bootstrap.ts', undefined, {}, undefined, undefined);
    assert.equal(result[0].resolvedModule?.resolvedFileName, 'file:///project/progressive.browser.ts');
});

test('a missing local import still reports a module resolution error', async () => {
    const Worker = await bundled;
    const uri = 'file:///project/bootstrap.ts';
    const models = [mirror(uri, 'import { value } from "./missing.js"; export { value };')];
    const worker = new Worker({ getMirrorModels: () => models,
        host: { openModel: async () => false, refreshDiagnostics: async () => {} },
    }, { fs: ['/project/bootstrap.ts'], compilerOptions: options, types: {},
        importMap: { $baseURL: 'file:///', imports: {}, scopes: {} } });
    await worker.doValidation(uri);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual((await worker.doValidation(uri)).map(d => d.code), [2307]);
});

test('a generated context created after the first diagnostic resolves without editing main.ts', async () => {
    const Worker=await bundled;
    const main='file:///project/main.ts';
    const declaration='file:///project/.needle/generated/project-context.d.ts';
    const models=[mirror(main,'import type { ProjectScriptContext } from "./.needle/generated/project-context.js"; export const renderer: ProjectScriptContext["renderer"] = "webgl";')];
    const contents=new Map();
    const refreshed=[];
    const worker=new Worker({getMirrorModels:()=>models,host:{
        openModel:async uri=>{if(!contents.has(uri))return false;models.push(mirror(uri,contents.get(uri)));return true;},
        refreshDiagnostics:async uri=>{refreshed.push(uri);},
    }},{fs:['/project/main.ts'],compilerOptions:options,types:{},importMap:{$baseURL:'file:///',imports:{},scopes:{}}});
    await worker.doValidation(main);await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual((await worker.doValidation(main)).map(d=>d.code),[2307]);
    refreshed.length=0;
    contents.set(declaration,'export type ProjectScriptContext = { renderer: "webgpu" };');
    await worker.fsNotify('create','/project/.needle',2);
    await worker.fsNotify('create','/project/.needle/generated',2);
    await worker.fsNotify('create','/project/.needle/generated/project-context.d.ts',1);
    await worker.doValidation(main);await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual((await worker.doValidation(main)).map(d=>d.code),[2322]);
    assert.ok(refreshed.includes(main),'file creation must refresh the existing diagnostic');
});

test('a pending missing-file response cannot poison resolution after the declaration was created',async()=>{
    const Worker=await bundled;
    const main='file:///project/main.ts';
    const declaration='file:///project/.needle/generated/project-context.d.ts';
    const models=[mirror(main,'import type { ProjectScriptContext } from "./.needle/generated/project-context.js"; export const renderer: ProjectScriptContext["renderer"] = "webgl";')];
    let finishMissing;
    let exists=false;
    const worker=new Worker({getMirrorModels:()=>models,host:{
        openModel:uri=>{
            if(exists && uri===declaration){models.push(mirror(uri,'export type ProjectScriptContext = { renderer: "webgpu" };'));return Promise.resolve(true);}
            return new Promise(resolve=>{finishMissing=()=>resolve(false);});
        },refreshDiagnostics:async()=>{},
    }},{fs:['/project/main.ts'],compilerOptions:options,types:{},importMap:{$baseURL:'file:///',imports:{},scopes:{}}});
    await worker.doValidation(main);assert.equal(typeof finishMissing,'function');
    exists=true;
    await worker.fsNotify('create','/project/.needle',2);
    await worker.fsNotify('create','/project/.needle/generated',2);
    await worker.fsNotify('create','/project/.needle/generated/project-context.d.ts',1);
    finishMissing();await new Promise(resolve=>setImmediate(resolve));
    await worker.doValidation(main);await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual((await worker.doValidation(main)).map(d=>d.code),[2322]);
});

test('workspace create/remove notifications use the same file URLs as the initial file list', async () => {
    const Worker = await bundled;
    const worker = new Worker({ getMirrorModels: () => [], host: {} }, {
        fs: [], compilerOptions: options, types: {}, importMap: { $baseURL: 'file:///', imports: {}, scopes: {} },
    });
    await worker.fsNotify('create', '/project/progressive.ts', 1);
    assert.deepEqual(worker.readDir('file:///project/'), [['progressive.ts', 1]]);
    await worker.fsNotify('remove', '/project/progressive.ts', 1);
    assert.deepEqual(worker.readDir('file:///project/'), []);
});

test('API query RPC awaits declarations and isolates its scope across configuration refresh', async () => {
    const Worker = await bundled;
    const uri = 'file:///api-query.ts';
    const models = [mirror(uri, 'import * as api from "runtime"; export { api };')];
    let open;
    const worker = new Worker({ getMirrorModels: () => models, host: {
        openModel: path => new Promise(resolve => {
            open = () => { models.push(mirror(path, '/** Selected API. */ export function chosen(): number { return 1; }')); resolve(true); };
        }),
        refreshDiagnostics: async () => {},
    } }, { fs: ['/api-query.ts', '/selected.ts'], compilerOptions: options, types: {},
        importMap: { $baseURL: 'file:///', imports: {}, scopes: {} } });
    const result = worker.queryNeedleApiSymbols(uri, { symbol: 'chosen' }, { runtime: 'file:///selected.ts' });
    assert.equal(typeof open, 'function');
    await worker.updateCompilerOptions({ importMap: { $baseURL: 'file:///', imports: {}, scopes: {} } });
    open();
    const response = await result;
    assert.equal(response.documentation, 'Selected API.', JSON.stringify(response));
    assert.deepEqual((await worker.doValidation(uri)).map(value => value.code), [2307]);
});
