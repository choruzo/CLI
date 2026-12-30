// Textos en inglés del catálogo de guías. El orden, los slugs y las marcas (`soon`) son
// los de guias.mjs; el build falla si falta alguno. Cada cuerpo está en src/en/guias/.

export const GUIDES_EN = {
  groups: {
    "Empezar": "Get started",
    "Trabajar con la CLI": "Working with the CLI",
    "Servidores": "Servers",
    "Desktop y Dot": "Desktop and Dot",
    "Entender cómo funciona": "How it works",
    "Consultar": "Reference"
  },
  items: {
    instalar: { title: "Install Stratum", short: "install", text: "Windows, Linux and macOS, with the installer or npm." },
    "conectar-un-modelo": { title: "Connect a model", short: "connect a model", text: "Ollama, llama.cpp, LiteLLM or OpenAI.", find: "provider local vllm api key" },
    "primera-tarea": { title: "Your first task", short: "first task", text: "From a question to a reviewed change.", find: "code project init undo" },
    planificar: { title: "Plan before touching anything", short: "planning", text: "Plan mode, approval and step-by-step execution.", find: "plan read-only" },
    "segundo-plano": { title: "Background tasks", short: "background", text: "Leave work in the daemon and pick it up later.", find: "daemon stratumd ps attach detach background approve" },
    "perfiles-y-skills": { title: "Profiles, skills and subagents", short: "profiles and skills", text: "Split the work and set how it gets done." },
    extensiones: { title: "Plugins and MCP servers", short: "plugins and MCP", text: "Add tools, commands and panels." },
    ssh: { title: "Connect a server over SSH", short: "connect over SSH", text: "Inventory, host fingerprint and bastion.", find: "remote host key jump" },
    produccion: { title: "Protect production", short: "protect production", text: "Environments, mandatory plans and read-only.", find: "environments staging" },
    diagnostico: { title: "Diagnose an incident", short: "diagnose", text: "Investigate without touching anything and keep the report.", find: "post mortem docker kubernetes logs" },
    desktop: { title: "Chat and Code in Desktop", short: "Desktop", text: "Install it, work with files and review changes.", find: "folders retention settings" },
    asistente: { title: "Set up the assistant", short: "the Dot assistant", text: "Dot, the box and the approval key.", find: "companion podman docker box" },
    documentos: { title: "Work with documents", short: "documents", text: "Read PDF and office files, compare them and create reports.", find: "excel word xlsx docx ocr" },
    "rutinas-y-conectores": { title: "Routines, Telegram and connectors", short: "routines and connectors", text: "What Dot does without being asked every time.", find: "watches reminders home assistant google voice grocy renfe" },
    permisos: { title: "What it can do without asking", short: "permissions", text: "Vetoes, confirmations and their limits.", find: "security guards git push destructive secrets" },
    traza: { title: "Read a session trace", short: "read the trace", text: "The viewer for everything the agent did.", find: "auditor trajectory tokens cache" },
    comandos: { title: "Commands and shortcuts", short: "commands", text: "CLI quick reference." },
    configuracion: { title: "Configuration file", short: "configuration", text: "Where it lives and what each section controls.", find: "stratumrc memory" },
    problemas: { title: "Troubleshooting", short: "troubleshooting", text: "Error messages and what to do.", find: "error 401 failure problems" }
  }
};

export const TASKS_EN = {
  "primera-tarea": { title: "Work on a code project", text: "Open the chat in your folder, ask for a change and review it." },
  ssh: { title: "Look after my servers", text: "Connect machines over SSH and mark which ones are production." },
  "segundo-plano": { title: "Leave tasks running", text: "Hand them to the daemon and close the terminal." },
  asistente: { title: "Have an assistant on my desktop", text: "Routines, documents and connectors with Dot." },
  "conectar-un-modelo": { title: "Use a model on my own machine", text: "Connect Ollama, llama.cpp or vLLM." }
};
