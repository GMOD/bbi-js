// Webpack's asset/inline rule turns .wasm imports into data URL strings at
// build time. wasm-bindgen ships a .wasm.d.ts that disagrees (typing it as
// a wasm exports namespace), so the build:wasm script deletes that file and
// this ambient module takes over.
declare module '*.wasm' {
  const url: string
  export default url
}
