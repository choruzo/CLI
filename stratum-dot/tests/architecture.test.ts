/**
 * Invariantes de arquitectura de Stratum Dot, comprobadas sobre el código:
 * Dot es un cliente del Stratum Protocol y nada más.
 *
 * @vitest-environment node
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const DOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(DOT, 'src');
const CLI_SRC = resolve(DOT, '..', 'stratum-cli', 'src');
const CLI_PROTOCOL = join(CLI_SRC, 'protocol');

function walk(dir: string, keep: (file: string) => boolean): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'target' || name === 'gen') continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full, keep));
    else if (keep(full)) out.push(full);
  }
  return out;
}

const isTest = (file: string) => /\.test\.tsx?$/.test(file) || file.includes(`${sep}testing${sep}`);
const frontend = walk(SRC, (f) => /\.tsx?$/.test(f));
const shipped = frontend.filter((f) => !isTest(f));
const rust = [...walk(join(DOT, 'crates'), (f) => f.endsWith('.rs')), ...walk(join(DOT, 'src-tauri', 'src'), (f) => f.endsWith('.rs'))];
const rustShipped = rust.filter((f) => !f.includes(`${sep}tests${sep}`));
// En CRLF (el checkout de Windows de la CI con autocrlf), las expresiones que cortan por `\n` no casan.
const read = (file: string) => readFileSync(file, 'utf-8').replace(/\r\n/g, '\n');
const rel = (file: string) => relative(DOT, file).split(sep).join('/');

/** Código sin comentarios: las reglas van sobre lo que se ejecuta, no sobre lo que se explica. */
function code(file: string): string {
  return read(file)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

/** Rust sin su módulo de tests (que va al final del fichero). */
function rustCode(file: string): string {
  return code(file).replace(/#\[cfg\(test\)\][\s\S]*$/, '');
}

function imports(file: string): string[] {
  const text = code(file);
  const out: string[] = [];
  for (const m of text.matchAll(/(?:import|export)\s[^'"]*?from\s+['"]([^'"]+)['"]/g)) out.push(m[1]!);
  for (const m of text.matchAll(/import\s+['"]([^'"]+)['"]/g)) out.push(m[1]!);
  for (const m of text.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]!);
  return out;
}

function resolveImport(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(from), spec.replace(/\.js$/, ''));
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return base;
}

describe('Dot solo conoce el contrato', () => {
  it('lo único que importa de stratum-cli es `src/protocol/`', () => {
    const outside: string[] = [];
    for (const file of frontend) {
      for (const spec of imports(file)) {
        const target = resolveImport(file, spec);
        if (!target || !target.startsWith(resolve(DOT, '..', 'stratum-cli'))) continue;
        if (!target.startsWith(CLI_PROTOCOL + sep)) outside.push(`${rel(file)} → ${spec}`);
      }
    }
    expect(outside).toEqual([]);
  });

  it('lo que entra en la app es `protocol/index` y `protocol/schemas`, nada más', () => {
    const used = new Set<string>();
    for (const file of shipped) {
      for (const spec of imports(file)) {
        const target = resolveImport(file, spec);
        if (target?.startsWith(CLI_PROTOCOL + sep)) used.add(relative(CLI_PROTOCOL, target));
      }
    }
    expect([...used].sort()).toEqual(['index.ts', 'schemas.ts']);
  });

  it('y desde ahí no se alcanza el runtime, ni de forma transitiva', () => {
    const seen = new Set<string>();
    const queue = [join(CLI_PROTOCOL, 'index.ts'), join(CLI_PROTOCOL, 'schemas.ts')];
    const bare = new Set<string>();
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const spec of imports(file)) {
        const target = resolveImport(file, spec);
        if (!target) bare.add(spec);
        else queue.push(target);
      }
    }
    const escaped = [...seen].filter((f) => !f.startsWith(CLI_PROTOCOL + sep));
    expect(escaped).toEqual([]);
    // Ni Node ni nada más que la librería de validación.
    expect([...bare]).toEqual(['zod']);
  });

  it('ningún fichero nombra el interior del harness', () => {
    const forbidden = /\b(SessionHost|StratumAgent|ReactLoop|ToolDispatcher|RunRegistry|EventHub|ApprovalCenter|PauseController|Stratumd|SessionPublisher)\b/;
    const hits = [...shipped.filter((f) => forbidden.test(code(f))), ...rustShipped.filter((f) => forbidden.test(rustCode(f)))];
    expect(hits.map(rel)).toEqual([]);
  });

  it('el reductor es el del contrato: Dot no tiene otro', () => {
    // Desde M12, seguir una sesión es la función compartida del contrato
    // (`followSession`, que reduce con `applySessionEvent`): la misma que usa Desktop.
    const apply = code(join(SRC, 'protocol', 'apply.ts'));
    expect(apply).toContain('followSession(');
    // Un reductor propio tendría un `switch` por tipo de evento que toca la foto.
    const reducers = shipped.filter((f) => {
      const text = code(f);
      return /case '(run|tool|session|approval|message)\.[a-z_]+'/.test(text) && /\b(toolCalls|approvals|partial)\s*[:=]/.test(text);
    });
    expect(reducers.map(rel)).toEqual([]);
    // En Rust tampoco: ni se nombra un tipo de evento de run, tool o mensaje.
    // La única excepción (M9) es la confirmación nativa, que **mira** los
    // `*.resolved` para cancelar una confirmación abierta: ni reduce ni reenvía.
    const confirmFile = join(DOT, 'crates', 'dot-link', 'src', 'confirm.rs');
    const rustReducers = rustShipped.filter(
      (f) => f !== confirmFile && /"(run|tool|message|approval)\.[a-z_]+"/.test(rustCode(f)),
    );
    expect(rustReducers.map(rel)).toEqual([]);
    const confirm = rustCode(confirmFile);
    expect([...confirm.matchAll(/"((?:run|tool|message|approval|question|plan|session)\.[a-z_]+)"/g)].map((m) => m[1]).sort()).toEqual([
      'approval.resolved',
      'plan.resolved',
      'question.resolved',
      'session.closed',
    ]);
    expect(confirm).not.toMatch(/\bsink\b|\.emit\(|DotEvent::\w+\s*\{[^}]*\}\s*\)/);
  });
});

/** Los comandos `dot_*`: la lista blanca entera. */
const COMMANDS = [
  'dot_answer_questions',
  'dot_approve',
  'dot_approver_lock',
  'dot_approver_status',
  'dot_approver_unlock',
  'dot_attach',
  'dot_box_screen',
  'dot_box_start',
  'dot_box_status',
  'dot_box_stop',
  'dot_cancel_run',
  'dot_channels_pair_begin',
  'dot_channels_pair_confirm',
  'dot_channels_status',
  'dot_channels_unpair',
  'dot_connectors_disable',
  'dot_connectors_enable',
  'dot_connectors_list',
  'dot_decide_plan',
  'dot_deny',
  'dot_doctor_run',
  'dot_document_download',
  'dot_document_share',
  'dot_focus_session',
  'dot_grants_revoke',
  'dot_hide',
  'dot_images_get',
  'dot_list_agents',
  'dot_list_models',
  'dot_memory_apply_proposal',
  'dot_memory_changes',
  'dot_memory_decisions',
  'dot_memory_dream',
  'dot_memory_forget',
  'dot_memory_proposals',
  'dot_memory_reclassify',
  'dot_memory_reject_proposal',
  'dot_memory_undo_change',
  'dot_new_companion_conversation',
  'dot_notify_health',
  'dot_notify_reminder',
  'dot_notify_routine',
  'dot_notify_watch',
  'dot_open_session',
  'dot_pause_run',
  'dot_quit',
  'dot_reminders_cancel',
  'dot_reminders_list',
  'dot_resume_run',
  'dot_resync_session',
  'dot_retry',
  'dot_routines_add',
  'dot_routines_list',
  'dot_routines_remove',
  'dot_routines_run',
  'dot_routines_update',
  'dot_session_memory',
  'dot_set_attention',
  'dot_start_run',
  'dot_steer_run',
  'dot_update_check',
  'dot_update_install',
  'dot_voice_cancel',
  'dot_voice_level',
  'dot_voice_start',
  'dot_voice_stop',
  'dot_watches_list',
  'dot_watches_pause',
  'dot_watches_remove',
  'dot_watches_resume',
];

describe('la frontera con el lado nativo', () => {
  const native = join(SRC, 'bridge', 'native.ts');

  it('solo `bridge/native.ts` habla con Tauri', () => {
    const users = shipped.filter((f) => imports(f).some((spec) => spec.startsWith('@tauri-apps/')));
    expect(users.map(rel)).toEqual(['src/bridge/native.ts']);
  });

  it('no hay RPC genérico: cada comando es un literal, y son los que Rust registra', () => {
    const text = code(native);
    const calls = [...text.matchAll(/\binvoke(?:<[^>]*>)?\(\s*([^,)]+)/g)].map((m) => m[1]!.trim());
    expect(calls.length).toBeGreaterThan(0);
    // Todos literales: no hay `invoke(method, …)` con un nombre que venga de fuera.
    expect(calls.filter((c) => !/^'dot_[a-z_]+'$/.test(c))).toEqual([]);
    const invoked = [...new Set(calls.map((c) => c.slice(1, -1)))].sort();

    const lib = code(join(DOT, 'src-tauri', 'src', 'lib.rs'));
    // M23: los dos del auto-update viven en `updates.rs`.
    const registered = [...lib.matchAll(/(?:commands|updates)::(dot_[a-z_]+)/g)].map((m) => m[1]!).sort();
    expect(invoked).toEqual(registered);
    expect(registered).toEqual(COMMANDS);
    // Los mismos, declarados en el manifiesto de `build.rs`: cada uno exige permiso.
    const build = code(join(DOT, 'src-tauri', 'build.rs'));
    const declared = [...build.matchAll(/"(dot_[a-z_]+)"/g)].map((m) => m[1]!).sort();
    expect(declared).toEqual(COMMANDS);
    expect(build).toContain('app_manifest(');
  });

  it('una sesión se abre sin entorno, sin `resume` y sin nada del sistema de ficheros', () => {
    const commands = rustCode(join(DOT, 'src-tauri', 'src', 'commands.rs'));
    const open = /pub async fn dot_open_session\(([\s\S]*?)\) ->/.exec(commands)?.[1] ?? '';
    const params = [...open.matchAll(/(\w+): (?:Option<String>|String)/g)].map((m) => m[1]);
    // Lo que el webview puede pedir al abrir: cuatro textos opcionales, y ninguno es un `env`.
    expect(params).toEqual(['cwd', 'agent', 'provider', 'model']);
    for (const file of rustShipped) {
      let text = rustCode(file);
      // Modo código de Desktop: `sessions.setReadOnly` lleva `readOnly`, y solo esa
      // llamada; abrir una sesión, nunca (se comprueba con el resto del fichero).
      if (file.endsWith(`${sep}link.rs`)) {
        const setReadOnly = /CallAction::SetReadOnly \{[\s\S]*?\n {8}\}\n/.exec(text)?.[0] ?? '';
        expect(setReadOnly).toContain('MainMethod::SessionsSetReadOnly');
        text = text.replace(setReadOnly, '');
      }
      // M20: la confirmación de un conector LEE `readOnly` de lo que contesta el
      // daemon (`connectors.list`); no es un parámetro de abrir sesión.
      if (file.endsWith(`${sep}confirm.rs`)) text = text.replace(/"readOnly"/g, '');
      expect(/"env"|"resume"\s*:|"readOnly"|"sessionProfile"/.test(text), rel(file)).toBe(false);
      // Solo un drop nativo concede acceso a un archivo, nunca una ruta del webview.
      if (file.endsWith(`${sep}documents.rs`)) {
        expect(text).not.toMatch(/read_dir|#\[tauri::command\]/);
        expect(text).toContain('.create_new(true)');
        expect(text).toContain('.join("exchange")');
        const share = /pub async fn dot_document_share[\s\S]*?\) ->/.exec(commands)?.[0] ?? '';
        expect(share).toContain('nonce: String');
        expect(share).not.toMatch(/path|cwd|file|dir/i);
        const download = /pub async fn dot_document_download[\s\S]*?\) ->/.exec(commands)?.[0] ?? '';
        expect(download).toContain('document_id: String');
        expect(download).not.toMatch(/path|cwd|file|dir/i);
        continue;
      }
      // El directorio viaja como texto: Dot no lo abre, no lo lista y no lo comprueba.
      if (!file.endsWith(`${sep}discovery.rs`) && !file.endsWith(`${sep}log.rs`) && !file.endsWith(`${sep}launcher.rs`)) {
        expect(/std::fs::|read_dir|tokio::fs::/.test(text), `${rel(file)} toca el sistema de ficheros`).toBe(false);
      }
    }
    const native = code(join(SRC, 'bridge', 'native.ts'));
    expect(native).not.toMatch(/\benv\b/);
  });

  it('la ventana principal solo escucha eventos y tiene sus comandos; las de desbloqueo y confirmación, nada', () => {
    const dir = join(DOT, 'src-tauri', 'capabilities');
    // Una sola capacidad, y es de la ventana principal.
    expect(readdirSync(dir)).toEqual(['default.json']);
    const capability = JSON.parse(read(join(dir, 'default.json')));
    expect(capability.windows).toEqual(['main']);
    // Del núcleo de Tauri, solo escuchar (M9): ni `core:default`, ni emitir, ni ventanas.
    expect([...capability.permissions].sort()).toEqual(
      [
        'core:event:allow-listen',
        'core:event:allow-unlisten',
        ...COMMANDS.map((c) => `allow-${c.replace(/_/g, '-')}`),
      ].sort(),
    );
    expect(JSON.stringify(capability.permissions)).not.toMatch(/core:default|core:window|core:webview|emit/);
    expect(JSON.stringify(capability)).not.toMatch(/"unlock"|"confirm|remote|fs:|shell:|dialog:|http:/);
    // M16: el aviso de una rutina lo muestra el lado nativo (`dot_notify_routine`); el webview no
    // tiene el permiso del plugin de notificaciones ni lo importa.
    expect(JSON.stringify(capability)).not.toMatch(/notification:/);
    expect(read(join(DOT, 'package.json'))).not.toMatch(/plugin-notification/);
    // M23: el auto-update, igual: solo `dot_update_check`/`dot_update_install` (`updates.rs`).
    expect(JSON.stringify(capability)).not.toMatch(/updater:/);
    expect(read(join(DOT, 'package.json'))).not.toMatch(/plugin-updater/);
    const conf = JSON.parse(read(join(DOT, 'src-tauri', 'tauri.conf.json')));
    // Sin red: el webview solo habla con el lado nativo.
    expect(conf.app.security.csp).toContain("default-src 'self'");
    expect(conf.app.security.csp).not.toMatch(/https?:\/\/(?!ipc\.localhost)/);
    // M23: el auto-update solo lee el manifiesto de su release fija y exige la
    // firma con la misma clave minisign que Desktop.
    expect(conf.plugins.updater.endpoints).toEqual([
      'https://github.com/choruzo/CLI/releases/download/dot-updater/latest.json',
    ]);
    const desktopConf = JSON.parse(read(join(DOT, '..', 'stratum-desktop', 'src-tauri', 'tauri.conf.json')));
    expect(conf.plugins.updater.pubkey).toBe(desktopConf.plugins.updater.pubkey);
    // Sin sidecar ni binarios externos: Dot no empaqueta un runtime.
    expect(conf.bundle.externalBin).toBeUndefined();
    expect(conf.bundle.resources).toBeUndefined();
  });

  it('el frontend no lee el endpoint, ni conoce credenciales, ni usa Node', () => {
    const banned: Array<[RegExp, string]> = [
      [/endpoint\.json|ipcPath|endpointDir/, 'el endpoint del daemon'],
      [/approverKey|approver_key/, 'la clave de aprobador'],
      [/core\.shutdown|core\.hello/, 'métodos que solo envía (o nunca envía) el lado nativo'],
      [/sessions\.close|sessions\.set/, 'cerrar o reconfigurar una sesión'],
      [/apiKey|baseUrl|api_key|base_url/, 'la configuración de un provider'],
      [/\.stratumrc|STRATUM\.md|\.stratum[/\\]/, 'ficheros de configuración de Stratum'],
      [/dangerouslySetInnerHTML|innerHTML|insertAdjacentHTML|document\.write/, 'HTML sin escapar'],
      [/\bprocess\.env\b|\brequire\(|from 'node:|from 'fs'|from 'net'|from 'os'|from 'path'/, 'Node'],
      [/\bfetch\(|XMLHttpRequest|WebSocket/, 'red'],
    ];
    const hits: string[] = [];
    for (const file of shipped) {
      const text = code(file);
      for (const [pattern, what] of banned) if (pattern.test(text)) hits.push(`${rel(file)}: ${what}`);
    }
    expect(hits).toEqual([]);
    // Ningún campo de contraseña en el webview: la clave se teclea en la ventana nativa de desbloqueo.
    for (const file of shipped) {
      expect(/type=["']password["']|type:\s*'password'|\bsecret\b|passphrase/i.test(code(file)), rel(file)).toBe(false);
    }
    // «token» solo aparece como uso de tokens del modelo (un contador), nunca como credencial.
    for (const file of shipped) {
      const stripped = code(file).replace(/tokensLabel|session\.tokens|tokens\.(status|total)|\{ tokens \}|Tokens/g, '');
      expect(/token/i.test(stripped), rel(file)).toBe(false);
    }
  });

  it('lo único que se guarda entre arranques son tres preferencias de interfaz', () => {
    const users = shipped.filter((f) => /localStorage|sessionStorage|indexedDB/.test(code(f)));
    expect(users.map(rel)).toEqual(['src/stores/uiStore.ts']);
    const ui = code(join(SRC, 'stores', 'uiStore.ts'));
    // El almacenamiento solo se toca en dos funciones, y solo con estas tres claves.
    expect(ui.match(/localStorage/g)).toHaveLength(3);
    const written = [...ui.matchAll(/writePreference\(\s*([A-Z_]+)/g)].map((m) => m[1]);
    const read = [...ui.matchAll(/readPreference\(\s*([A-Z_]+)/g)].map((m) => m[1]);
    expect(new Set([...written, ...read])).toEqual(new Set(['SELECTED_KEY', 'LAST_CWD_KEY', 'DISMISSED_UPDATE_KEY']));
    const names = [...ui.matchAll(/'(stratum-dot\.[A-Za-z]+)'/g)].map((m) => m[1]).sort();
    expect(names).toEqual(['stratum-dot.dismissedUpdate', 'stratum-dot.lastCwd', 'stratum-dot.selectedSession']);
  });

  it('la conversación no se guarda ni se reconstruye en Dot: sale de la foto', () => {
    const ui = code(join(SRC, 'stores', 'uiStore.ts'));
    // Lo que se persiste nunca es un mensaje, un borrador ni una foto.
    for (const m of ui.matchAll(/writePreference\(([^)]*)\)/g)) {
      expect(/draft|message|snapshot|text\b/i.test(m[1]!), m[0]).toBe(false);
    }
    // Nadie trata los eventos de mensaje por su cuenta, salvo el registro de actividad (que solo los nombra).
    const handlers = shipped.filter((f) => /'message\.(delta|completed)'/.test(code(f)));
    expect(handlers.map(rel)).toEqual(['src/protocol/activity.ts']);
    // El transcript se pinta de `snapshot.messages`: no hay un store de mensajes.
    const stores = walk(join(SRC, 'stores'), (f) => f.endsWith('.ts')).map(code).join('\n');
    expect(stores).not.toMatch(/\bmessages\s*[:=]\s*\[/);
    const transcript = code(join(SRC, 'components', 'Transcript.tsx'));
    expect(transcript).toMatch(/const \{ messages, messagesTruncated, partial \} = snapshot;/);
  });
});

describe('resolver es cosa de la persona', () => {
  it('solo `app/resolve.ts` pide resolver, y nada más en el webview lo hace', () => {
    const resolvers = shipped.filter((f) => /\bnative\.(approve|deny|answerQuestions|decidePlan)\(/.test(code(f)));
    expect(resolvers.map(rel)).toEqual(['src/app/resolve.ts']);
    // Nadie resuelve al llegar algo: ni el puente, ni los stores.
    for (const dir of ['bridge', 'stores', 'protocol']) {
      for (const file of walk(join(SRC, dir), (f) => /\.tsx?$/.test(f) && !isTest(f))) {
        if (file.endsWith(`${sep}native.ts`)) continue;
        expect(/\bnative\.(approve|deny|answerQuestions|decidePlan)\(/.test(code(file)), rel(file)).toBe(false);
      }
    }
    // Una sola tarjeta de resolución.
    const cards = shipped.filter((f) => /useResolve\(/.test(code(f))).map(rel);
    expect(cards).toEqual(['src/app/resolve.ts', 'src/components/InteractionCard.tsx']);
  });
});

describe('el lado nativo', () => {
  const link = join(DOT, 'crates', 'dot-link');

  it('el cliente del protocolo no depende de Tauri', () => {
    const manifest = read(join(link, 'Cargo.toml'));
    expect(manifest).not.toMatch(/tauri/);
    const users = walk(join(link, 'src'), (f) => f.endsWith('.rs')).filter((f) => /\btauri::/.test(code(f)));
    expect(users).toEqual([]);
  });

  it('los nombres de método salen de dos listas cerradas de `wire.rs`, una por conexión, y Dot usa su perfil', () => {
    // Sin CRLF: un checkout en Windows los añade.
    const wire = rustCode(join(link, 'src', 'wire.rs')).replace(/\r\n/g, '\n');
    const block = (type: string) => {
      const start = wire.indexOf(`impl WireMethod for ${type} {`);
      expect(start, type).toBeGreaterThan(-1);
      const end = wire.indexOf('\n}\n', start);
      return [...wire.slice(start, end).matchAll(/=> "([a-z]+\.[a-zA-Z]+)"/g)].map((m) => m[1]!).sort();
    };
    const main = block('MainMethod');
    const approver = block('ApproverMethod');
    // Principal (compartida con Desktop desde M12): ni apagar, ni aprobar, ni alojar. De los
    // jobs, solo cancelar uno (modo código de Desktop: solo resta); Dot no lo tiene en su perfil.
    expect(main).toEqual([
      'agents.list',
      'approvals.list',
      'box.screen',
      'box.start',
      'box.status',
      'box.stop',
      // Navegador del agente (modo código de Desktop: mirarlo y moverlo); Dot no lo tiene en su perfil.
      'browser.navigate',
      'browser.screen',
      'channels.pairBegin',
      'channels.status',
      'channels.unpair',
      // M20: los conectores del asistente (listar y desactivar; activar va por el aprobador).
      'connectors.disable',
      'connectors.list',
      'core.hello',
      'doctor.run',
      'events.subscribe',
      'events.unsubscribe',
      // Modo código de Desktop (solo lectura); Dot no los tiene en su perfil.
      'git.changes',
      'git.diff',
      'grants.revoke',
      'images.get',
      // Modo código de Desktop: pasar a job el comando en primer plano; Dot no lo tiene.
      'jobs.background',
      'jobs.cancel',
      'memory.applyProposal',
      'memory.changes',
      'memory.decisions',
      // Modo código de Desktop: los STRATUM.md del proyecto de la sesión; Dot no lo tiene.
      'memory.documents',
      'memory.dream',
      'memory.forget',
      'memory.proposals',
      'memory.reclassify',
      'memory.rejectProposal',
      'memory.undoChange',
      'models.list',
      'reminders.cancel',
      'reminders.list',
      'routines.add',
      'routines.list',
      'routines.remove',
      'routines.run',
      'routines.update',
      'runs.cancel',
      'runs.pause',
      'runs.resume',
      'runs.start',
      'runs.steer',
      // Modo código de Desktop: pregunta lateral (/btw); Dot no la tiene en su perfil.
      'sessions.ask',
      'sessions.close',
      'sessions.context',
      // PL5.5 comparte el transporte. Solo Desktop puede consultar los plugins de Código.
      'sessions.extensions',
      'sessions.get',
      'sessions.history',
      // Modo código de Desktop: `/init` y, más abajo, `/mcp reload`; Dot no los tiene.
      'sessions.init',
      // Modo código de Desktop: cómo está montada la sesión (solo lectura); Dot no lo tiene.
      'sessions.inspect',
      'sessions.memory',
      'sessions.open',
      'sessions.reloadMcp',
      'sessions.setAgent',
      'sessions.setModel',
      // Modo código de Desktop: el perfil de sesión; Dot no lo tiene en su perfil.
      'sessions.setProfile',
      'sessions.setReadOnly',
      // Modo código de Desktop: los turnos deshacibles (solo lectura); Dot no lo tiene.
      'sessions.turns',
      'skills.list',
      // Panel de trayectoria de Desktop (solo lectura); Dot no la tiene en su perfil.
      'trace.subscribe',
      'trace.unsubscribe',
      // M25 fase 4: la voz (la graba Dot; Desktop no la tiene).
      'voice.append',
      'voice.begin',
      'voice.cancel',
      'voice.end',
      // M22: los vigilantes del asistente (listar, pausar, reanudar y quitar). `watches.add` exige `approve` y no va.
      'watches.list',
      'watches.pause',
      'watches.remove',
      'watches.resume',
    ]);
    expect(wire).not.toContain('"watches.add"');
    // Lo que Dot puede pedir es su perfil (`ClientProfile::DOT` en `link.rs`): de `sessions.*`
    // solo abrir y leer una; de `runs.*`, iniciar y gobernar; de lo pendiente, solo listarlo
    // (para la confirmación nativa); de la caja del asistente (M14), consultarla, arrancarla y
    // pararla, nunca borrarla; de las rutinas (M16), listarlas, crearlas, cambiarlas, borrarlas y dispararlas. Ni cerrar, ni reconfigurar, ni el historial de M11.
    const linkRs = rustCode(join(link, 'src', 'link.rs')).replace(/\r\n/g, '\n');
    const dotStart = linkRs.indexOf('const DOT_METHODS: &[MainMethod] = &[');
    expect(dotStart).toBeGreaterThan(-1);
    const dotMethods = [...linkRs.slice(dotStart, linkRs.indexOf('];', dotStart)).matchAll(/MainMethod::(\w+)/g)]
      .map((m) => m[1]!)
      .sort();
    expect(dotMethods).toEqual([
      'AgentsList',
      'ApprovalsList',
      'BoxScreen',
      'BoxStart',
      'BoxStatus',
      'BoxStop',
      'ChannelsPairBegin',
      'ChannelsStatus',
      'ChannelsUnpair',
      'ConnectorsDisable',
      'ConnectorsList',
      'CoreHello',
      'DoctorRun',
      'EventsSubscribe',
      'EventsUnsubscribe',
      'GrantsRevoke',
      'ImagesGet',
      'MemoryApplyProposal',
      'MemoryChanges',
      'MemoryDecisions',
      'MemoryDream',
      'MemoryForget',
      'MemoryProposals',
      'MemoryReclassify',
      'MemoryRejectProposal',
      'MemoryUndoChange',
      'ModelsList',
      'RemindersCancel',
      'RemindersList',
      'RoutinesAdd',
      'RoutinesList',
      'RoutinesRemove',
      'RoutinesRun',
      'RoutinesUpdate',
      'RunsCancel',
      'RunsPause',
      'RunsResume',
      'RunsStart',
      'RunsSteer',
      'SessionsGet',
      'SessionsMemory',
      'SessionsOpen',
      'VoiceAppend',
      'VoiceBegin',
      'VoiceCancel',
      'VoiceEnd',
      'WatchesList',
      'WatchesPause',
      'WatchesRemove',
      'WatchesResume',
    ]);
    // Crear un vigilante exige `approve`: ni el perfil de Dot ni ningún `CallAction` lo tienen.
    expect(dotMethods).not.toContain('WatchesAdd');
    expect(dotMethods).not.toContain('SessionsExtensions');
    expect(rustCode(join(link, 'src', 'state.rs'))).not.toContain('WatchesAdd');
    // El navegador del agente es de Desktop: Dot no lo mira ni lo mueve.
    expect(dotMethods.some((m) => m.startsWith('Browser'))).toBe(false);
    // La app de Dot se presenta con su perfil, y solo con él.
    const dotApp = rustCode(join(DOT, 'src-tauri', 'src', 'lib.rs'));
    expect(dotApp).toContain('ClientProfile::DOT');
    expect(dotApp).not.toContain('ClientProfile::DESKTOP');
    // Aprobador: saludar y resolver (y, M18, emparejar un chat: da autoridad; y deshacer
    // turnos, que exige `approve`: modo código de Desktop). Ni observar, ni conducir, ni apagar.
    expect(approver).toEqual([
      'approvals.resolve',
      'channels.pairConfirm',
      // M20: activar un conector suma capacidad.
      'connectors.enable',
      'core.hello',
      'plans.decide',
      'questions.answer',
      'sessions.revert',
    ]);
    const all = [...wire.matchAll(/=> "([a-z]+\.[a-zA-Z]+)"/g)].map((m) => m[1]!);
    expect(all.length).toBe(main.length + approver.length);
    // Fuera de `wire.rs` nadie escribe un método a mano.
    const method = /"(core|sessions|runs|approvals|questions|plans|jobs|host|memory|agents|models|trace|box|routines|channels|connectors|browser|git)\.[a-zA-Z]+"/;
    const strays = rustShipped.filter((f) => !f.endsWith(`${sep}wire.rs`) && method.test(rustCode(f)));
    expect(strays.map(rel)).toEqual([]);
  });

  it('Dot no apaga el daemon; la conexión principal no aprueba y la de aprobador no conduce', () => {
    const approverFile = join(link, 'src', 'approver.rs');
    const secretFile = join(link, 'src', 'secret.rs');
    for (const file of rustShipped) {
      const text = rustCode(file);
      expect(/core\.shutdown/.test(text), rel(file)).toBe(false);
      // Cerrar Dot (o una vista) no cierra sesiones: fuera de la lista de `wire.rs` (que
      // comparte con Desktop) el método no se nombra, y el perfil de Dot no lo lleva.
      if (!file.endsWith(`${sep}wire.rs`)) {
        expect(/"(sessions\.close|sessions\.set\w*|sessions\.revert|jobs\.cancel)"/.test(text), rel(file)).toBe(false);
      }
      // Ni `host` ni `broker`, en ninguna conexión.
      expect(/"host"|"broker"/.test(text), rel(file)).toBe(false);
      // El rol de aprobador y la clave, solo en la pieza del aprobador.
      if (file !== approverFile && file !== secretFile) {
        expect(/"approver"|approverKey/.test(text), rel(file)).toBe(false);
      }
    }
    const main = rustCode(join(link, 'src', 'link.rs'));
    expect(main).toContain('"roles": ["operator"]');
    // La principal no conoce al aprobador; el aprobador no conoce los métodos principales.
    expect(main).not.toMatch(/ApproverMethod|approver::|ApproverSecret/);
    const approver = rustCode(approverFile);
    expect(approver).toContain('json!(["approver"])');
    expect(approver).not.toMatch(/MainMethod|"operator"|"observer"/);
    // Antes de dar la autoridad por buena, el daemon tiene que haber concedido `approve`.
    expect(approver).toMatch(/Some\("approve"\)/);
  });

  it('la clave de aprobador no tiene copia, ni forma de imprimirse, ni de llegar al webview', () => {
    const secret = rustCode(join(link, 'src', 'secret.rs'));
    expect(secret).toMatch(/pub struct ApproverSecret\(/);
    // Sin derivar nada: ni Clone, ni Debug, ni Serialize. Y se borra al soltarse.
    expect(secret).not.toMatch(/#\[derive\([^)]*\)\]\s*pub struct ApproverSecret/);
    expect(secret).not.toMatch(/impl\s+(Clone|std::fmt::Debug|fmt::Debug|Display|Serialize)\s+for\s+ApproverSecret/);
    expect(secret).toContain('Zeroizing');
    // En el shell, solo la ventana de desbloqueo crea una; ningún comando la recibe.
    const tauri = walk(join(DOT, 'src-tauri', 'src'), (f) => f.endsWith('.rs'));
    const makers = tauri.filter((f) => /ApproverSecret::from_bytes/.test(rustCode(f))).map(rel);
    expect(makers).toEqual(['src-tauri/src/unlock.rs']);
    const commands = rustCode(join(DOT, 'src-tauri', 'src', 'commands.rs'));
    expect(commands).not.toMatch(/ApproverSecret|\bkey: String|secret|password/i);
    // Y la ventana de desbloqueo solo acepta lo que viene de ella.
    const unlock = rustCode(join(DOT, 'src-tauri', 'src', 'unlock.rs'));
    expect(unlock).toMatch(/ctx\.webview_label\(\) != WINDOW/);
  });

  it('el Dot compacto: sin IPC ni capacidad, y solo entrega texto a la ventana principal', () => {
    const ask = rustCode(join(DOT, 'src-tauri', 'src', 'ask.rs'));
    // Solo acepta lo que viene de su ventana, con el nonce de la página servida.
    expect(ask).toMatch(/ctx\.webview_label\(\) != WINDOW/);
    expect(ask).toMatch(/authentic/);
    // No conoce el protocolo: ni el enlace, ni métodos, ni la autoridad de aprobar.
    expect(ask).not.toMatch(/dot_link|CallAction|MainMethod|broker|ApproverSecret/);
    // Lo escrito va solo a «main».
    expect(ask).toMatch(/emit_to\(\s*"main"/);
    // Ninguna capacidad incluye su ventana, y el webview no recibe el permiso del atajo.
    const capability = read(join(DOT, 'src-tauri', 'capabilities', 'default.json'));
    expect(capability).not.toMatch(/"ask"|global-shortcut/);
    expect(read(join(DOT, 'package.json'))).not.toMatch(/plugin-global-shortcut/);
    // Su página no carga nada de fuera ni llama a Tauri.
    for (const file of ['index.html', 'ask.js']) {
      const page = read(join(DOT, 'src-tauri', 'ask', file));
      expect(page).not.toMatch(/https?:\/\/|__TAURI|invoke\(/);
    }
  });

  it('sin TCP ni HTTP: el canal es el pipe que publica el daemon', () => {
    const hits = rustShipped.filter((f) => /TcpStream|TcpListener|127\.0\.0\.1|localhost:|reqwest|hyper::/.test(rustCode(f)));
    expect(hits.map(rel)).toEqual([]);
  });

  it('Dot no escribe el endpoint ni lanza un daemon por su cuenta', () => {
    for (const file of rustShipped) {
      const text = rustCode(file);
      // El endpoint solo se lee (se abre para leer, sin seguir enlaces: `discovery.rs`).
      if (/ENDPOINT_FILE|endpoint\.json/.test(text)) {
        expect(
          /fs::write|File::create|\.write\(true\)|\.create\(true\)|\.append\(true\)|create_new|fs::rename|remove_file/.test(text),
          `${rel(file)} escribe junto al endpoint`,
        ).toBe(false);
      }
    }
    const launcher = rustCode(join(link, 'src', 'launcher.rs'));
    // El único arranque es el comando oficial.
    expect(launcher).toContain('"daemon".to_string(), "start".to_string()');
    expect(launcher).not.toMatch(/"run"|daemon run/);
  });
});

describe('M9 — pedir no es resolver', () => {
  const tauriSrc = join(DOT, 'src-tauri', 'src');
  const linkSrc = join(DOT, 'crates', 'dot-link', 'src');

  it('desde un comando, lo sensible solo sale confirmado: un único `broker.resolve`, tras `needs_confirmation`', () => {
    const commands = rustCode(join(tauriSrc, 'commands.rs'));
    expect(commands.match(/\bbroker\s*\.resolve\(/g)?.length).toBe(1);
    expect(commands).toMatch(/if !action\.needs_confirmation\(\) \{\s*return state\.broker\.resolve\(action\)/);
    expect(commands).toMatch(/\.confirm\s*\.request\(/);
    expect(commands).toMatch(/resolve_confirmed\(confirmed\)/);
    // La frase de una confirmación con nombre no viaja desde el webview.
    const approve = /pub async fn dot_approve<R: Runtime>\(([\s\S]*?)\) ->/.exec(commands)?.[1] ?? '';
    expect(approve).not.toMatch(/phrase/);
    // Ningún comando confirma: confirmar solo llega por la página nativa.
    expect(commands).not.toMatch(/\.confirm\(&|\.confirm\s*\.confirm\(|ConfirmedAction/);
  });

  it('ni argv ni el entorno llevan credenciales: el lanzador no pasa nada más que `daemon start`', () => {
    const launcher = rustCode(join(linkSrc, 'launcher.rs'));
    expect(launcher).not.toMatch(/\.envs?\(|token|approver|secret/i);
    for (const file of rustShipped) {
      expect(/set_var\(|remove_var\(/.test(rustCode(file)), rel(file)).toBe(false);
    }
    // Ni el log del lado nativo recibe la frase, las respuestas o el plan.
    for (const file of [join(linkSrc, 'confirm.rs'), join(linkSrc, 'approver.rs'), join(tauriSrc, 'confirm.rs')]) {
      for (const call of rustCode(file).matchAll(/logger\s*\.\s*(?:info|warn|error)\(([\s\S]*?)\);/g)) {
        expect(/phrase|answers?|plan|description|confirm_phrase|secret|token/i.test(call[1]!), `${rel(file)}: ${call[1]}`).toBe(false);
      }
    }
  });

  it('una `ConfirmedAction` solo la crea la puerta de confirmación', () => {
    const makers = [...rustShipped]
      .filter((f) => /ConfirmedAction::new\(/.test(rustCode(f)))
      .map(rel)
      .sort();
    expect(makers).toEqual(['crates/dot-link/src/confirm.rs']);
    const approver = rustCode(join(linkSrc, 'approver.rs'));
    // Sin campos públicos ni constructor público.
    expect(approver).toMatch(/pub struct ConfirmedAction \{\s*action: ApproverAction,\s*epoch: u64,\s*\}/);
    expect(approver).toMatch(/pub\(crate\) fn new\(action: ApproverAction, epoch: u64\)/);
  });

  it('en el shell, solo la página nativa de confirmación confirma, y solo para su ventana', () => {
    const confirmers = walk(tauriSrc, (f) => f.endsWith('.rs'))
      .filter((f) => /\.confirm\(&link, &broker/.test(rustCode(f)))
      .map(rel);
    expect(confirmers).toEqual(['src-tauri/src/confirm.rs']);
    const page = rustCode(join(tauriSrc, 'confirm.rs'));
    expect(page).toMatch(/ctx\.webview_label\(\)/);
    expect(page).toMatch(/nonce_of\(&label\)/);
    expect(page).toMatch(/current_nonce\(\)/);
    // Lo que enseña la ventana no lleva credenciales.
    const view = rustCode(join(linkSrc, 'confirm.rs'));
    expect(view).not.toMatch(/approverKey|ApproverSecret|token/i);
  });
});
