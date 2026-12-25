/**
 * Lo que comparten los servers de fixtures de los evals. Nunca entra en un
 * server de la caja.
 */

/**
 * Un `fetch` que lleva toda petición al mundo falso que dice `variable`, un
 * servidor en loopback del runner de evals (`src/eval/worlds/`). Sin esa
 * variable, o si no es loopback, el proceso acaba: un server de fixtures jamás
 * habla con el servicio de verdad.
 */
export function worldFetch(variable: string): typeof fetch {
  const world = process.env[variable] ?? '';
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(world)) {
    process.stderr.write(`[fixture] ${variable} no es una URL de loopback\n`);
    process.exit(2);
  }
  return (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    return fetch(`${world}${url.pathname}${url.search}`, init);
  };
}
