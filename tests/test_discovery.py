"""LAN discovery across macOS and Ubuntu; no network or SSH connections are made."""
import ipaddress
import json
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import board_link


class LocalSubnetTests(unittest.TestCase):
    def read(self, platform, output, **kwargs):
        with patch.object(board_link.sys, "platform", platform), patch.object(
                board_link.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, output, "")) as run:
            nets = board_link.local_subnets(**kwargs)
        return [str(net) for net in nets], run.call_args.args[0]

    def test_macos_hex_masks_and_interface_filters(self):
        output = """lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
    inet 127.0.0.1 netmask 0xff000000
en0: flags=8863<UP,BROADCAST,RUNNING,SIMPLEX,MULTICAST> mtu 1500
    inet 192.168.0.7 netmask 0xffffff00 broadcast 192.168.0.255
    inet 192.168.0.8 netmask 0xffffff00 broadcast 192.168.0.255
en1: flags=8863<UP,BROADCAST,RUNNING,SIMPLEX,MULTICAST> mtu 1500
    inet 10.1.2.3 netmask 0xffff0000 broadcast 10.1.255.255
en2: flags=8863<UP,BROADCAST,RUNNING,SIMPLEX,MULTICAST> mtu 1500
    inet 172.16.4.5 netmask 0xfffffc00 broadcast 172.16.7.255
en3: flags=8822<BROADCAST,SIMPLEX,MULTICAST> mtu 1500
    inet 192.168.5.7 netmask 0xffffff00
utun0: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1380
    inet 10.8.0.2 --> 10.8.0.1 netmask 0xffffff00
"""
        nets, cmd = self.read("darwin", output)
        self.assertEqual(cmd, ["ifconfig"])
        self.assertEqual(nets, ["192.168.0.0/24", "172.16.4.0/22"])

    def test_linux_json_filters_and_deduplicates_addresses(self):
        def interface(flags, *addresses):
            return {"flags": flags, "addr_info": [
                {"family": "inet", "local": addr, "prefixlen": prefix} for addr, prefix in addresses]}
        output = json.dumps([
            interface(["UP", "LOOPBACK"], ("127.0.0.1", 8)),
            interface(["UP", "BROADCAST"], ("192.168.0.7", 24), ("192.168.0.9", 24),
                      ("172.16.4.5", 22), ("10.0.0.7", 16), ("bad", 24), ("192.0.2.1", 31)),
            interface(["BROADCAST"], ("192.168.5.7", 24)),
            interface(["UP", "POINTOPOINT"], ("10.8.0.2", 24)),
        ])
        nets, cmd = self.read("linux", output)
        self.assertEqual(cmd, ["ip", "-j", "-4", "addr", "show"])
        self.assertEqual(nets, ["192.168.0.0/24", "172.16.4.0/22"])

    def test_linux_falls_back_to_dotted_ifconfig_masks(self):
        output = """eth0: flags=4163<UP,BROADCAST,RUNNING,MULTICAST>  mtu 1500
        inet 192.168.0.7  netmask 255.255.255.0  broadcast 192.168.0.255
"""
        for failure in (FileNotFoundError(), subprocess.CalledProcessError(1, "ip"),
                        subprocess.TimeoutExpired("ip", 5),
                        subprocess.CompletedProcess([], 0, "invalid json", "")):
            with self.subTest(failure=failure), patch.object(board_link.sys, "platform", "linux"), patch.object(
                    board_link.subprocess, "run", side_effect=[failure, subprocess.CompletedProcess([], 0, output, "")]) as run:
                self.assertEqual([str(n) for n in board_link.local_subnets()], ["192.168.0.0/24"])
                self.assertEqual(run.call_args.args[0], ["ifconfig"])

    def test_missing_tools_reports_an_actionable_error(self):
        with patch.object(board_link.sys, "platform", "linux"), patch.object(
                board_link.subprocess, "run", side_effect=FileNotFoundError()):
            with self.assertRaisesRegex(board_link.BoardError, "iproute2"):
                board_link.local_subnets()

    def test_linux_without_ipv4_returns_no_networks(self):
        nets, _ = self.read("linux", "[]")
        self.assertEqual(nets, [])

    def test_invalid_noncontiguous_masks_are_ignored(self):
        nets, _ = self.read("darwin", "en0: flags=1<UP>\n    inet 192.168.0.7 netmask 0xff00ff00\n")
        self.assertEqual(nets, [])


class ScanTests(unittest.TestCase):
    def test_non_ubuntu_ssh_hosts_are_probed_and_overlapping_ranges_are_deduplicated(self):
        link = board_link.BoardLink(lambda event: None, config=Path("/nonexistent/robot-lab-test.json"))
        banners = {"192.0.2.1": "SSH-2.0-OpenSSH_9.6 Debian", "192.0.2.2": "SSH-2.0-dropbear_2024.86",
                   "192.0.2.3": "HTTP/1.1 200 OK", "192.0.2.4": None,
                   "192.0.2.5": "SSH-2.0-OpenSSH_9.6 Ubuntu", "192.0.2.6": "SSH-2.0-OpenSSH_9.6"}
        def probe(host):
            # SSH alone does not identify a robot: the real probe checks robotd or asks for auth.
            return None if host == "192.0.2.6" else {"host": host, "state": "robot"}
        with patch.object(board_link, "local_subnets", return_value=[ipaddress.ip_network("192.0.2.0/29"),
                                                                    ipaddress.ip_network("192.0.2.0/30")]), patch.object(
                board_link, "ssh_banner", side_effect=banners.get) as banner, patch.object(link, "probe", side_effect=probe) as check:
            result = link.scan()
        self.assertEqual(banner.call_count, 6)
        self.assertEqual({call.args[0] for call in check.call_args_list},
                         {"192.0.2.1", "192.0.2.2", "192.0.2.5", "192.0.2.6"})
        self.assertEqual([row["host"] for row in result["boards"]], ["192.0.2.1", "192.0.2.2", "192.0.2.5"])

    def test_saved_hostname_can_be_listed_alongside_ip_addresses(self):
        link = board_link.BoardLink(lambda event: None, initial="robot.local", config=Path("/nonexistent/robot-lab-test.json"))
        with patch.object(board_link, "local_subnets", return_value=[ipaddress.ip_network("192.0.2.0/30")]), patch.object(
                board_link, "ssh_banner", return_value="SSH-2.0-OpenSSH"), patch.object(
                link, "probe", side_effect=lambda host: {"host": host, "state": "auth"}):
            self.assertEqual([row["host"] for row in link.scan()["boards"]],
                             ["192.0.2.1", "192.0.2.2", "robot.local"])
