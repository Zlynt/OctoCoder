#!/bin/sh
# Creates the self-signed certificate that signs the macOS app (see scripts/sign-mac.cjs).
#
#   sh scripts/make-signing-cert.sh [output folder]     (default: ~/OctoCoder-signing)
#
# Run it once. Keep the folder it writes safe and backed up, and never commit it: every future build
# must be signed with this same certificate, or installed copies refuse to update and macOS asks
# again for folder access. It prints the commands that store it as GitHub repository secrets.
set -eu

out="${1:-$HOME/OctoCoder-signing}"
name="OctoCoder Signing"
days=7300 # 20 years: renewing it means a new identity

if [ -e "$out/octocoder-signing.p12" ]; then
  echo "$out/octocoder-signing.p12 already exists; not replacing it." >&2
  exit 1
fi
mkdir -p "$out"
chmod 700 "$out"

cat > "$out/openssl.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = ext
prompt = no
[dn]
CN = $name
[ext]
basicConstraints = critical, CA:false
keyUsage = critical, digitalSignature
extendedKeyUsage = critical, codeSigning
subjectKeyIdentifier = hash
EOF

openssl req -x509 -newkey rsa:3072 -nodes -days "$days" -sha256 \
  -config "$out/openssl.cnf" -keyout "$out/octocoder-signing.key" -out "$out/octocoder-signing.crt" 2>/dev/null

password="$(openssl rand -base64 24)"
# Old PKCS#12 algorithms: macOS's `security import` cannot read the newer defaults.
openssl pkcs12 -export -legacy -in "$out/octocoder-signing.crt" -inkey "$out/octocoder-signing.key" \
  -name "$name" -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 \
  -passout "pass:$password" -out "$out/octocoder-signing.p12" 2>/dev/null \
  || openssl pkcs12 -export -in "$out/octocoder-signing.crt" -inkey "$out/octocoder-signing.key" \
    -name "$name" -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 \
    -passout "pass:$password" -out "$out/octocoder-signing.p12"
printf '%s' "$password" > "$out/p12-password.txt"
rm -f "$out/octocoder-signing.key" "$out/openssl.cnf" # the key lives on inside the password-protected .p12
chmod 600 "$out"/*

sha1="$(openssl x509 -in "$out/octocoder-signing.crt" -noout -fingerprint -sha1 | sed 's/.*=//; s/://g')"

cat <<EOF

Created in $out:
  octocoder-signing.p12   certificate and private key (keep it secret, back it up)
  p12-password.txt        its password
  octocoder-signing.crt   the certificate alone (public)
  SHA-1: $sha1

Store it as GitHub secrets (run from the repository folder):
  base64 -i "$out/octocoder-signing.p12" | gh secret set MAC_CERT_P12
  gh secret set MAC_CERT_PASSWORD < "$out/p12-password.txt"
EOF
