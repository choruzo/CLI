// El mismo plugin en Ink y Desktop (dot-probe).
export const plugin = (version) => `export default {id:'muestra',apiVersion:1,setup(api){
 api.registerPanel({id:'muestra',title:'Servicios',render:()=>({type:'table',columns:['Nombre','Estado'],rows:[['prueba-${version}','ok']]})});
 api.addPromptBlock({title:'Turnos',body:'VERSION-${version}'});
 api.registerCommand('muestra',{description:'Diálogo de prueba',async handler(_,{ui}){
   const service=await ui.select({title:'Elige servicio',options:['postgres','redis']});
   const items=await ui.multiSelect({title:'Elige opciones',options:['uno','dos']});
   const count=await ui.input({title:'Cantidad',required:true,validate:v=>v==='3'?undefined:'Se requieren tres'});
   const form=await ui.form({title:'Ficha',fields:[{name:'nombre',label:'Nombre completo',required:true},{name:'zona',label:'Región',defaultValue:'sur'}]});
   if(form.nombre!=='Ana'||form.zona!=='sur')throw new Error('Formulario incorrecto');
   ui.progress('Montando informe',0.5);
   const ok=await ui.confirm({title:'Ver cambios'});
   if(ok)await ui.show({title:'Cambios del servicio',content:{type:'diff',lines:['-antes','+despues']}});
   return {text:[service,items.join(','),count,ok].join(' / ')};
 }});
}}`;
