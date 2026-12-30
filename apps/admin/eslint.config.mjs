import hooks from "eslint-plugin-react-hooks";
import base from "../../packages/protocol/eslint.config.mjs";

export default [
  ...base,
  { ...hooks.configs.flat.recommended, files: ["src/**/*.{ts,tsx}"] },
];
