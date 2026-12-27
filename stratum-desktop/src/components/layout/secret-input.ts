/** Texto que parece una clave: se pinta con puntos, sin ser un campo de contraseña. */
export const SECRET_INPUT_PROPS = {
  type: 'text',
  className: 'settings-input settings-input--secret',
  autoComplete: 'off',
  autoCorrect: 'off',
  autoCapitalize: 'off',
  spellCheck: false,
} as const;
