// Catálogo de guías. De aquí salen el índice, la barra lateral de cada guía y el
// «anterior / siguiente». El orden es el de lectura. El cuerpo de cada una está
// en src/guias/<slug>.html.

export const GUIDES = [
  {
    title: "Empezar",
    items: [
      { slug: "instalar", title: "Instalar Stratum", short: "instalar", text: "Windows, Linux y macOS, con instalador o npm." },
      { slug: "conectar-un-modelo", title: "Conectar un modelo", short: "conectar un modelo", text: "Ollama, llama.cpp, LiteLLM u OpenAI.", find: "provider proveedor local vllm api key" },
      { slug: "primera-tarea", title: "Tu primera tarea", short: "primera tarea", text: "De una pregunta a un cambio revisado.", find: "código proyecto init undo deshacer" }
    ]
  },
  {
    title: "Trabajar con la CLI",
    items: [
      { slug: "planificar", title: "Planificar antes de tocar", short: "planificar", text: "Modo plan, aprobación y ejecución por pasos.", find: "plan solo lectura read-only" },
      { slug: "segundo-plano", title: "Tareas en segundo plano", short: "segundo plano", text: "Dejar trabajo en el daemon y retomarlo después.", find: "daemon stratumd ps attach detach background aprobar" },
      { slug: "perfiles-y-skills", title: "Perfiles, skills y subagentes", short: "perfiles y skills", text: "Repartir el trabajo y fijar cómo se hace." },
      { slug: "extensiones", title: "Plugins y servidores MCP", short: "plugins y MCP", text: "Añadir herramientas, comandos y paneles." }
    ]
  },
  {
    title: "Servidores",
    items: [
      { slug: "ssh", title: "Conectar un servidor por SSH", short: "conectar por SSH", text: "Inventario, huella del host y bastión.", find: "remoto host clave" },
      { slug: "produccion", title: "Proteger producción", short: "proteger producción", text: "Entornos, planes obligatorios y solo lectura.", find: "entornos environments staging" },
      { slug: "diagnostico", title: "Diagnosticar un incidente", short: "diagnosticar", text: "Investigar sin tocar nada y guardar el informe.", soon: true, find: "post mortem docker kubernetes logs" }
    ]
  },
  {
    title: "Desktop y Dot",
    items: [
      { slug: "desktop", title: "Chat y Código en Desktop", short: "Desktop", text: "Instalar, trabajar con archivos y revisar cambios.", find: "escritorio carpetas retención ajustes" },
      { slug: "asistente", title: "Poner en marcha el asistente", short: "el asistente de Dot", text: "Dot, la caja y la clave de aprobación.", find: "companion podman docker caja" },
      { slug: "documentos", title: "Trabajar con documentos", short: "documentos", text: "Leer PDF y ofimática, comparar y crear informes.", find: "excel word xlsx docx ocr" },
      { slug: "rutinas-y-conectores", title: "Rutinas, Telegram y conectores", short: "rutinas y conectores", text: "Lo que Dot hace sin que se lo pidas cada vez.", find: "vigilantes recordatorios home assistant google voz grocy renfe" }
    ]
  },
  {
    title: "Entender cómo funciona",
    items: [
      { slug: "permisos", title: "Qué puede hacer sin preguntar", short: "permisos", text: "Vetos, confirmaciones y sus límites.", find: "seguridad guardas git push destructivo secretos" },
      { slug: "traza", title: "Leer la traza de una sesión", short: "leer la traza", text: "El visor de todo lo que hizo el agente.", find: "auditor trayectoria tokens caché" }
    ]
  },
  {
    title: "Consultar",
    items: [
      { slug: "comandos", title: "Comandos y atajos", short: "comandos", text: "Referencia rápida de la CLI." },
      { slug: "configuracion", title: "Fichero de configuración", short: "configuración", text: "Dónde vive y qué controla cada sección.", find: "stratumrc memoria" },
      { slug: "problemas", title: "Problemas frecuentes", short: "problemas", text: "Mensajes de error y qué hacer.", find: "error 401 fallo" }
    ]
  }
];

// La lista «¿Qué quieres hacer?» que abre el índice.
export const TASKS = [
  { slug: "primera-tarea", title: "Trabajar en un proyecto de código", text: "Abrir el chat en tu carpeta, pedir un cambio y revisarlo." },
  { slug: "ssh", title: "Cuidar de mis servidores", text: "Conectar máquinas por SSH y marcar cuáles son producción." },
  { slug: "segundo-plano", title: "Dejar tareas en marcha", text: "Lanzarlas al daemon y cerrar la terminal." },
  { slug: "asistente", title: "Tener un asistente en el escritorio", text: "Rutinas, documentos y conectores con Dot." },
  { slug: "conectar-un-modelo", title: "Usar un modelo en mi equipo", text: "Conectar Ollama, llama.cpp o vLLM." }
];
