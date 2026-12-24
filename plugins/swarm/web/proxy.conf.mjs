// Points `ng serve` at a running dashboard. Set SWARM_DASHBOARD to use another one.
const target = process.env.SWARM_DASHBOARD ?? "https://127.0.0.1:7331";

export default Object.fromEntries(
  ["/api", "/events", "/manifest.webmanifest", "/swarm-ca.crt"].map((path) => [path, { target, secure: false, changeOrigin: true }]),
);
