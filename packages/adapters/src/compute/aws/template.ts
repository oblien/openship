import type { MachineRequest } from "../machine";
import { machineBootstrap } from "../machine";

/** One stack owns its network, Elastic IP and VM. A size change cannot replace the instance. */
export function awsMachineTemplate(
  { spec, publicKey }: MachineRequest,
  image: string,
  availabilityZone?: string,
) {
  const ref = (id: string) => ({ Ref: id });
  const rule = (port: number, cidr: string) => ({
    IpProtocol: "tcp",
    FromPort: port,
    ToPort: port,
    CidrIp: cidr,
  });
  return {
    AWSTemplateFormatVersion: "2010-09-09",
    Resources: {
      Vpc: {
        Type: "AWS::EC2::VPC",
        Properties: { CidrBlock: "10.81.0.0/24", EnableDnsSupport: true, EnableDnsHostnames: true },
      },
      Subnet: {
        Type: "AWS::EC2::Subnet",
        Properties: {
          VpcId: ref("Vpc"),
          CidrBlock: "10.81.0.0/24",
          AvailabilityZone: availabilityZone,
        },
      },
      Gateway: { Type: "AWS::EC2::InternetGateway" },
      Attachment: {
        Type: "AWS::EC2::VPCGatewayAttachment",
        Properties: { VpcId: ref("Vpc"), InternetGatewayId: ref("Gateway") },
      },
      Routes: { Type: "AWS::EC2::RouteTable", Properties: { VpcId: ref("Vpc") } },
      DefaultRoute: {
        Type: "AWS::EC2::Route",
        DependsOn: "Attachment",
        Properties: {
          RouteTableId: ref("Routes"),
          DestinationCidrBlock: "0.0.0.0/0",
          GatewayId: ref("Gateway"),
        },
      },
      SubnetRoutes: {
        Type: "AWS::EC2::SubnetRouteTableAssociation",
        Properties: { SubnetId: ref("Subnet"), RouteTableId: ref("Routes") },
      },
      Firewall: {
        Type: "AWS::EC2::SecurityGroup",
        Properties: {
          GroupDescription: "OpenShip public Edge and controller SSH",
          VpcId: ref("Vpc"),
          SecurityGroupIngress: [
            rule(22, spec.managementIp + "/32"),
            rule(80, "0.0.0.0/0"),
            rule(443, "0.0.0.0/0"),
            ...(spec.ports ?? []).map((p) => ({
              IpProtocol: p.protocol,
              FromPort: p.port,
              ToPort: p.port,
              CidrIp: p.source,
            })),
          ],
        },
      },
      Interface: {
        Type: "AWS::EC2::NetworkInterface",
        Properties: { SubnetId: ref("Subnet"), GroupSet: [ref("Firewall")] },
      },
      Address: { Type: "AWS::EC2::EIP", DependsOn: "Attachment", Properties: { Domain: "vpc" } },
      AddressAttachment: {
        Type: "AWS::EC2::EIPAssociation",
        Properties: {
          AllocationId: { "Fn::GetAtt": ["Address", "AllocationId"] },
          NetworkInterfaceId: ref("Interface"),
        },
      },
      Machine: {
        Type: "AWS::EC2::Instance",
        // SSH-only cloud-init uses local files. The routes can finish while Linux boots.
        // Older requests install packages at boot and need working outbound routing first.
        DependsOn: spec.bootstrap === "ssh-only"
          ? ["AddressAttachment"]
          : ["DefaultRoute", "SubnetRoutes", "AddressAttachment"],
        Properties: {
          ImageId: image,
          InstanceType: spec.size,
          NetworkInterfaces: [{ DeviceIndex: "0", NetworkInterfaceId: ref("Interface") }],
          MetadataOptions: { HttpTokens: "required", HttpPutResponseHopLimit: 1 },
          BlockDeviceMappings: [
            {
              DeviceName: "/dev/sda1",
              Ebs: {
                VolumeSize: spec.diskGiB,
                VolumeType: "gp3",
                Encrypted: true,
                DeleteOnTermination: true,
              },
            },
          ],
          UserData: Buffer.from(machineBootstrap({ publicKey, spec })).toString("base64"),
        },
      },
    },
    Outputs: {
      ...(availabilityZone && { AvailabilityZone: { Value: availabilityZone } }),
      Instance: { Value: ref("Machine") },
      Address: { Value: ref("Address") },
      Image: { Value: image },
      Size: { Value: spec.size },
    },
  };
}
