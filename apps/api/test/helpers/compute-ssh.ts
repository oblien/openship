import { vi } from "vitest";
import ssh2 from "ssh2";
import type { Duplex } from "node:stream";
import { connect, type AddressInfo } from "node:net";

export async function listenForComputeSsh(
  ip: string,
  host: string,
  loginKey: () => string | undefined,
  onExec: () => void,
  dockerSocket?: string,
) {
  const clients = new Set<ssh2.Connection>();
  function forwardDocker(stream: Duplex) {
    const socket = connect(dockerSocket!);
    stream.on("error", () => socket.destroy()).on("close", () => socket.destroy());
    socket.on("error", () => stream.destroy());
    stream.pipe(socket).pipe(stream);
  }
  const ssh = new ssh2.Server({ hostKeys: [host] }, (client) => {
    clients.add(client);
    client.once("close", () => clients.delete(client));
    client.on("openssh.streamlocal", (accept, reject, info) => {
      if (!dockerSocket || info.socketPath !== "/var/run/docker.sock") return reject();
      forwardDocker(accept());
    });
    client
      .on("authentication", (auth) => {
        if (
          auth.method === "publickey" &&
          loginKey() &&
          auth.key.data.toString("base64") === loginKey() &&
          auth.username === "root"
        )
          auth.accept();
        else auth.reject();
      })
      .on("ready", () =>
        client.on("session", (allow) =>
          allow().on("exec", (accept, _deny, info) => {
            const stream = accept();
            if (dockerSocket && info.command === "docker system dial-stdio") {
              forwardDocker(stream);
              return;
            }
            onExec();
            stream.exit(info.command.split(" && ").at(-1) === "true" ? 0 : 1);
            stream.end();
          }),
        ),
      );
  });
  await new Promise<void>((resolve) => ssh.listen(0, "127.0.0.1", resolve));
  const port = (ssh.address() as AddressInfo).port;
  const dial = ssh2.Client.prototype.connect;
  vi.spyOn(ssh2.Client.prototype, "connect").mockImplementation(function (
    this: ssh2.Client,
    config,
  ) {
    if (config.host !== ip) throw new Error("Unexpected SSH destination");
    return dial.call(this, { ...config, host: "127.0.0.1", port });
  });
  return async () => {
    for (const client of clients) client.end();
    await new Promise<void>((resolve) => ssh.close(() => resolve()));
  };
}
