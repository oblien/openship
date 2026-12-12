import { machineBootstrap, machineName, type MachineRequest } from "../machine";

/** Deployment stacks track exactly this destination's resources within a customer-selected resource group. */
export function azureMachineTemplate(request: MachineRequest) {
  const name = machineName(request.id);
  const location = request.spec.region;
  const network = "Microsoft.Network/";
  const compute = "Microsoft.Compute/virtualMachines";
  const netVersion = "2024-05-01";
  const vmVersion = "2024-07-01";
  const id = (type: string) => `[resourceId('${type}', '${name}')]`;
  const rule = (port: number, source: string, protocol = "Tcp", priority = port + 200) => ({
    name: "ingress-" + priority,
    properties: {
      priority,
      protocol,
      access: "Allow",
      direction: "Inbound",
      sourceAddressPrefix: source,
      sourcePortRange: "*",
      destinationAddressPrefix: "*",
      destinationPortRange: String(port),
    },
  });
  return {
    $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
    contentVersion: "1.0.0.0",
    resources: [
      {
        type: network + "networkSecurityGroups",
        apiVersion: netVersion,
        name,
        location,
        properties: {
          securityRules: [
            rule(22, request.spec.managementIp + "/32"),
            rule(80, "Internet"),
            rule(443, "Internet"),
            ...(request.spec.ports ?? []).map((p, i) =>
              rule(p.port, p.source, p.protocol === "tcp" ? "Tcp" : "Udp", 1000 + i),
            ),
          ],
        },
      },
      {
        type: network + "virtualNetworks",
        apiVersion: netVersion,
        name,
        location,
        properties: {
          addressSpace: { addressPrefixes: ["10.81.0.0/24"] },
          subnets: [{ name: "machines", properties: { addressPrefix: "10.81.0.0/24" } }],
        },
      },
      {
        type: network + "publicIPAddresses",
        apiVersion: netVersion,
        name,
        location,
        sku: { name: "Standard" },
        properties: { publicIPAllocationMethod: "Static" },
      },
      {
        type: network + "networkInterfaces",
        apiVersion: netVersion,
        name,
        location,
        dependsOn: ["virtualNetworks", "publicIPAddresses", "networkSecurityGroups"].map((type) =>
          id(network + type),
        ),
        properties: {
          networkSecurityGroup: { id: id(network + "networkSecurityGroups") },
          ipConfigurations: [
            {
              name: "primary",
              properties: {
                privateIPAllocationMethod: "Dynamic",
                subnet: {
                  id: `[resourceId('Microsoft.Network/virtualNetworks/subnets','${name}','machines')]`,
                },
                publicIPAddress: { id: id(network + "publicIPAddresses") },
              },
            },
          ],
        },
      },
      {
        type: compute,
        tags: { "openship-destination": request.id },
        apiVersion: vmVersion,
        name,
        location,
        dependsOn: [id(network + "networkInterfaces")],
        properties: {
          hardwareProfile: { vmSize: request.spec.size },
          networkProfile: { networkInterfaces: [{ id: id(network + "networkInterfaces") }] },
          storageProfile: {
            imageReference: {
              publisher: "Canonical",
              offer: "ubuntu-24_04-lts",
              sku: "server",
              version: "latest",
            },
            osDisk: {
              name: name + "-os",
              createOption: "FromImage",
              deleteOption: "Delete",
              diskSizeGB: request.spec.diskGiB,
              managedDisk: { storageAccountType: "StandardSSD_LRS" },
            },
          },
          osProfile: {
            computerName: name,
            adminUsername: "openship",
            customData: Buffer.from(machineBootstrap(request)).toString("base64"),
            linuxConfiguration: {
              disablePasswordAuthentication: true,
              ssh: {
                publicKeys: [
                  {
                    path: "/home/openship/.ssh/authorized_keys",
                    keyData: request.publicKey,
                  },
                ],
              },
            },
          },
        },
      },
      {
        type: compute + "/runCommands",
        apiVersion: vmVersion,
        name: name + "/host-identity",
        location,
        dependsOn: [id(compute)],
        properties: {
          asyncExecution: false,
          timeoutInSeconds: 1200,
          source: {
            script:
              "set -eu\ncloud-init status --wait >/dev/null\ntest -f /var/lib/cloud/openship-ready\nprintf 'OPENSHIP_SSH_HOST_KEY=%s\\n' \"$(cat /etc/ssh/ssh_host_ed25519_key.pub)\"",
          },
        },
      },
    ],
  };
}
