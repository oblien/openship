import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { ValidationError } from "@repo/contracts";
import type { ArtifactAdapter } from "./prepare";

/** Framework-dependent ASP.NET Core only. No SDK, restore or user build commands. */
export const dotnet: ArtifactAdapter = {
  kind: "dotnet",
  matches(entry, files) {
    if (!/^(?:[^/]+\/)?[A-Za-z0-9_][A-Za-z0-9_.-]*\.dll$/.test(entry)) return false;
    const stem = entry.slice(0, -4);
    return files.has(stem + ".runtimeconfig.json") && files.has(stem + ".deps.json");
  },
  async inspect(directory, filename, files) {
    if (files.has("libcoreclr.so") || [...files].some(path => path.endsWith("/libcoreclr.so")))
      throw new ValidationError("Self-contained .NET publishes are not supported.");
    const stem = join(directory, filename.slice(0, -4));
    if (!(await stat(stem + ".dll")).size) throw new ValidationError("The selected DLL is empty.");
    const config = stem + ".runtimeconfig.json";
    const dependencies = stem + ".deps.json";
    if ((await stat(config)).size > 1024 ** 2 || (await stat(dependencies)).size > 32 * 1024 ** 2)
      throw new ValidationError("Publish metadata too large");
    const options = JSON.parse(await readFile(config, "utf8")).runtimeOptions;
    const deps = JSON.parse(await readFile(dependencies, "utf8"));
    const frameworks = options?.frameworks ?? [options?.framework];
    if (typeof options?.tfm !== "string" || typeof deps?.runtimeTarget?.name !== "string")
      throw new ValidationError("Missing .NET runtime information.");
    const major = /^net(6|8|9|10)\.0$/.exec(options?.tfm)?.[1];
    const target = /^\.NETCoreApp,Version=v(\d+)\.0(?:\/linux-(x64|arm64))?$/.exec(deps.runtimeTarget?.name);
    if (!major || target?.[1] !== major || options.includedFrameworks || !Array.isArray(frameworks) ||
        !frameworks.some(f => f?.name === "Microsoft.AspNetCore.App") ||
        frameworks.some(f => !["Microsoft.NETCore.App", "Microsoft.AspNetCore.App"].includes(f?.name) ||
          typeof f.version !== "string" || !/^\d+\.0\.\d+$/.test(f.version) || !f.version.startsWith(major + ".")))
      throw new ValidationError("Expected a framework-dependent ASP.NET Core publish for Linux.");
    const version = major + ".0";
    const port = 8080;
    const entrypoint = ["sh", "-c", 'exec dotnet "$1" --urls "http://0.0.0.0:${PORT:-8080}"', "dotnet", filename];
    return {
      runtime: "ASP.NET Core " + version,
      architecture: target[2] as "x64" | "arm64" | undefined,
      port,
      dockerfile: [
        "FROM mcr.microsoft.com/dotnet/aspnet:" + version,
        "WORKDIR /app",
        "ADD publish.tar.gz ./",
        // .NET 8+ supplies a non-root app user. Use its numeric UID on older images.
        major === "6" ? "USER 1654:1654" : "USER $APP_UID",
        "EXPOSE " + port,
        "ENTRYPOINT " + JSON.stringify(entrypoint),
        "",
      ].join("\n"),
    };
  },
};
