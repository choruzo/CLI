// stratum chat --plugin ./examples/plugins/docker.mjs
// Solo lectura. La consulta se ejecuta al mostrar el panel o invocar /docker.
import { execa } from 'execa';

async function docker(args, signal) {
  const result = await execa('docker', args, {
    cancelSignal: signal,
    all: args[0] === 'logs',
    reject: false,
    timeout: 4000,
    maxBuffer: 512 * 1024,
    windowsHide: true,
  });
  if (result.failed)
    throw new Error(
      result.timedOut
        ? 'Docker tardó más de 4 s. Comprueba el motor.'
        : 'No se pudo consultar Docker. Comprueba el ejecutable y el acceso al motor.',
    );
  return result.all ?? result.stdout;
}
async function containers(signal) {
  const value = await docker(['ps', '--format', '{{.Names}}\t{{.Status}}\t{{.Image}}'], signal);
  return value ? value.split(/\r?\n/).map((line) => line.split('\t')) : [];
}
export default {
  id: 'docker',
  apiVersion: 1,
  setup(api) {
    api.registerPanel({
      id: 'docker',
      title: 'Contenedores',
      refreshInterval: 5000,
      async render({ signal }) {
        const rows = await containers(signal);
        return rows.length
          ? { type: 'table', columns: ['Nombre', 'Estado', 'Imagen'], rows }
          : { type: 'text', text: 'Sin contenedores en ejecución' };
      },
    });
    api.registerCommand('docker', {
      description: 'Inspecciona los últimos mensajes de un contenedor',
      async handler(_, { ui, signal }) {
        if (!ui) return { text: 'Abre el chat interactivo para usar /docker.' };
        ui.progress('Consultando Docker', 0.2);
        const names = (await containers(signal)).map((row) => row[0]);
        if (!names.length) return { text: 'Sin contenedores en ejecución' };
        const name = await ui.select({ title: 'Elegir contenedor', options: names });
        const lines = await ui.input({
          title: 'Número de líneas',
          defaultValue: '100',
          required: true,
          validate: (value) =>
            /^(?:[1-9]\d{0,2}|1000)$/.test(value) ? undefined : 'Escribe un entero entre 1 y 1000',
        });
        ui.progress('Leyendo registros', 0.75);
        const logs = await docker(['logs', '--tail', lines, '--', name], signal);
        await ui.show({ title: name, content: { type: 'log', lines: logs.split(/\r?\n/) } });
      },
    });
  },
};
