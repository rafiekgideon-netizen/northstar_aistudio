// Optional build-time switch for a deliberately disconnected demonstration.
// API authorisation is independent and always enforced on the server.
// Defaults to local device-only mode when not explicitly connected to a live backend.
export function devicePreview() {
  return import.meta.env.VITE_NORTHSTAR_DEVICE_ONLY !== 'false'
}
