#!/usr/bin/env python3
"""Generate a local CA + server cert for LAN HTTPS (install ca.crt on devices)."""

from __future__ import annotations

import argparse
import ipaddress
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID


def _project_root() -> Path:
    return Path(__file__).resolve().parent.parent


def _certs_dir() -> Path:
    return _project_root() / "certs"


def _is_ip(value: str) -> bool:
    try:
        ipaddress.ip_address(value)
        return True
    except ValueError:
        return False


def _load_or_create_ca(certs: Path, force_ca: bool) -> tuple[rsa.RSAPrivateKey, x509.Certificate]:
    ca_key_path = certs / "ca.key"
    ca_crt_path = certs / "ca.crt"

    if ca_key_path.is_file() and ca_crt_path.is_file() and not force_ca:
        key = serialization.load_pem_private_key(ca_key_path.read_bytes(), password=None)
        if not isinstance(key, rsa.RSAPrivateKey):
            raise SystemExit(f"Unsupported CA key type in {ca_key_path}")
        cert = x509.load_pem_x509_certificate(ca_crt_path.read_bytes())
        print(f"Reusing existing CA: {ca_crt_path}")
        return key, cert

    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    subject = issuer = x509.Name(
        [
            x509.NameAttribute(NameOID.COUNTRY_NAME, "IN"),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Operations Hub Local CA"),
            x509.NameAttribute(NameOID.COMMON_NAME, "Operations Hub Local CA"),
        ]
    )
    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(days=3650))
        .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                key_cert_sign=True,
                crl_sign=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(key, hashes.SHA256())
    )

    ca_key_path.write_bytes(
        key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.TraditionalOpenSSL,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    ca_crt_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    print(f"Wrote CA: {ca_crt_path}")
    return key, cert


def _write_server_cert(
    certs: Path,
    ca_key: rsa.RSAPrivateKey,
    ca_cert: x509.Certificate,
    hosts: list[str],
) -> None:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    cn = hosts[0]
    subject = x509.Name(
        [
            x509.NameAttribute(NameOID.COUNTRY_NAME, "IN"),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Operations Hub"),
            x509.NameAttribute(NameOID.COMMON_NAME, cn),
        ]
    )
    san_entries: list[x509.GeneralName] = []
    for host in hosts:
        if _is_ip(host):
            san_entries.append(x509.IPAddress(ipaddress.ip_address(host)))
        else:
            san_entries.append(x509.DNSName(host))

    now = datetime.now(timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(ca_cert.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - timedelta(minutes=1))
        .not_valid_after(now + timedelta(days=825))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                key_encipherment=True,
                content_commitment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(
            x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),
            critical=False,
        )
        .add_extension(x509.SubjectAlternativeName(san_entries), critical=False)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()),
            critical=False,
        )
        .sign(ca_key, hashes.SHA256())
    )

    key_path = certs / "key.pem"
    cert_path = certs / "cert.pem"
    key_path.write_bytes(
        key.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.TraditionalOpenSSL,
            encryption_algorithm=serialization.NoEncryption(),
        )
    )
    cert_path.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    print(f"Wrote server key:  {key_path}")
    print(f"Wrote server cert: {cert_path}")
    print(f"SANs: {', '.join(hosts)}")


def _print_install_hints(certs: Path) -> None:
    ca = certs / "ca.crt"
    print()
    print("Install the CA on each device that should trust HTTPS / install the PWA:")
    print(f"  CA file: {ca}")
    print()
    print("Windows:")
    print("  Double-click ca.crt → Install Certificate → Local Machine")
    print("  → Place all certificates in: Trusted Root Certification Authorities")
    print()
    print("Android (Chrome PWA):")
    print("  Settings → Security → Encryption & credentials → Install a certificate")
    print("  → CA certificate → select ca.crt (screen lock usually required)")
    print("  Then open https://<LAN-IP>:5443 in Chrome → Install app")
    print("  (Remove any old HTTP home-screen shortcut first.)")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Generate a local CA and server certificate for Operations Hub HTTPS."
    )
    parser.add_argument(
        "--host",
        action="append",
        dest="hosts",
        required=True,
        help="DNS name or IP for the cert SAN (repeatable). Include the LAN IP phones use.",
    )
    parser.add_argument(
        "--force-ca",
        action="store_true",
        help="Regenerate the CA even if ca.key / ca.crt already exist.",
    )
    args = parser.parse_args(argv)

    # Dedupe, preserve order; always ensure localhost loopback if only LAN given is fine as-is.
    hosts: list[str] = []
    for h in args.hosts:
        h = h.strip()
        if h and h not in hosts:
            hosts.append(h)
    if not hosts:
        print("At least one --host is required.", file=sys.stderr)
        return 2

    certs = _certs_dir()
    certs.mkdir(parents=True, exist_ok=True)

    ca_key, ca_cert = _load_or_create_ca(certs, force_ca=args.force_ca)
    _write_server_cert(certs, ca_key, ca_cert, hosts)
    _print_install_hints(certs)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
