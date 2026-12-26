export default {
  id: 'example',
  apiVersion: 1,
  setup(api) {
    api.addPromptBlock({ title: 'Estilo', body: 'PL2-DEMO' });
    api.registerCommand('localdemo', {
      description: 'Muestra un dato',
      handler: (args) => ({ text: 'Dato local: ' + args }),
    });
    api.registerCommand('askdemo', {
      description: 'Pregunta al agente',
      handler: (args) => ({ prompt: 'Consulta PL2 ' + args }),
    });
    api.registerTool({
      name: 'lookup',
      description: 'Devuelve un dato de ejemplo',
      parameters: { type: 'object', properties: {} },
      execute() {
        api.notify('consulta completada');
        return 'resultado PL2';
      },
    });
  },
};
