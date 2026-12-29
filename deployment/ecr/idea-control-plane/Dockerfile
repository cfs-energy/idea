# syntax=docker/dockerfile:1.29@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Build the control-plane image. IDEA_CONTAINER_ROLE selects the task process.
# Use the repository root as the build context:
#   docker buildx build --platform linux/arm64 \
#     --build-context dcv-packages=/path/to/dcv-packages \
#     -f deployment/ecr/idea-control-plane/Dockerfile --build-arg IDEA_VERSION=26.12.2 .
# Copy the release tarballs into this directory before the build.
# The dcv-packages context contains checksums.txt, the broker RPM, both gateway RPMs,
# and both DCV archives. checksums.txt covers each package file, one sha256sum entry
# per line; it only proves the context arrived intact. Authenticity comes from the
# NICE signing key committed beside this file (see the install step below).
# Each architecture-dependent step declares ARG TARGETARCH inside its stage and reads the
# value the builder supplies. Do not declare TARGETARCH before the first FROM: under the
# dockerfile:1.7 frontend a global declaration with no default shadows the builder's value,
# every stage then sees an empty string, and the build only works if a single architecture is
# passed by hand, which a two-architecture build cannot do.

# OpenPBS 23.06 embeds CPython and needs eval.h, removed after Python 3.10.
# AL2023 supplies python3-devel at 3.9 for OpenPBS and Python 3.13 for the modules.
# The PostgreSQL major version must match an existing PBS_HOME/datastore/PG_VERSION.
# PBS_HOME lives on shared storage; pbs_dblock permits one server at a time.
# A replacement keeps the datastore and server name while jobs stay on execution hosts.
FROM public.ecr.aws/amazonlinux/amazonlinux:2023@sha256:e21d9648cbc2158506b0f7568656266afcdc76d9cc2d122b4161ac5f3c549f89 AS pbs

ARG OPENPBS_VERSION=23.06.06
ARG OPENPBS_URL=https://github.com/openpbs/openpbs/archive/v23.06.06.tar.gz
ARG OPENPBS_SHA384=8a4d7f9c326fd1de5c103e700422bc4d49edc9d50f142c033e9e7de8d10d52f5c4f92e902e107b8e89d3e12c147ebef4

# python3-devel is 3.9 here, which is what supplies eval.h.
RUN dnf install -y --setopt=install_weak_deps=False \
    gcc gcc-c++ make libtool autoconf automake tar gzip \
    hwloc-devel libX11-devel libXt-devel libedit-devel libical-devel ncurses-devel \
    perl postgresql17-devel python3-devel tcl-devel tk-devel swig \
    expat-devel openssl-devel libXext-devel libXft-devel zlib-devel \
    && dnf clean all

WORKDIR /build
# A checksum failure inside the pipe has to fail the step.
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
RUN set -eux; \
    curl -fsSL -o openpbs.tar.gz "${OPENPBS_URL}"; \
    echo "${OPENPBS_SHA384}  openpbs.tar.gz" | sha384sum -c -; \
    tar xzf openpbs.tar.gz; \
    cd "openpbs-${OPENPBS_VERSION}"; \
    ./autogen.sh; \
    ./configure PBS_VERSION="${OPENPBS_VERSION}" --prefix=/opt/pbs; \
    make -j"$(nproc)"; \
    make install; \
    /opt/pbs/libexec/pbs_postinstall; \
    chmod 4755 /opt/pbs/sbin/pbs_iff; \
    chmod 0755 /opt/pbs/sbin/pbs_rcp

FROM public.ecr.aws/amazonlinux/amazonlinux:2023@sha256:e21d9648cbc2158506b0f7568656266afcdc76d9cc2d122b4161ac5f3c549f89 AS ldap-wheel

# python-ldap is the lock's only pin with a C extension and no wheel, so it is built here and
# the runtime stage carries no compiler or headers. The wheel comes from the hashed source
# archive in the same lock the release bundles install from, built with the lock's setuptools.
RUN dnf install -y --setopt=install_weak_deps=False \
      python3.13 python3.13-pip python3.13-devel gcc openldap-devel cyrus-sasl-devel \
  && dnf clean all
COPY requirements/runtime.txt /tmp/runtime.txt
RUN set -eux; \
    for PIN in setuptools python-ldap; do \
      awk -v pin="^${PIN}==" '$0 ~ pin {p=1} p{print; if ($0 !~ /\\$/) exit}' /tmp/runtime.txt > "/tmp/${PIN}.txt"; \
      grep -q -- '--hash=sha256:' "/tmp/${PIN}.txt"; \
    done; \
    python3.13 -m pip install --no-cache-dir --require-hashes --no-deps -r /tmp/setuptools.txt; \
    python3.13 -m pip wheel --no-cache-dir --require-hashes --no-deps --no-build-isolation --check-build-dependencies \
      -w /wheels -r /tmp/python-ldap.txt; \
    ls /wheels/python_ldap-*.whl

FROM public.ecr.aws/amazonlinux/amazonlinux:2023@sha256:e21d9648cbc2158506b0f7568656266afcdc76d9cc2d122b4161ac5f3c549f89 AS dcv-runtime

ARG TARGETARCH

ENV IDEA_APP_DEPLOY_DIR=/opt/idea/app
ENV PYTHONUNBUFFERED=1
ENV LC_ALL="en_US.UTF-8" \
    LC_CTYPE="en_US.UTF-8" \
    LANG="en_US.UTF-8"
ENV PATH="/opt/pbs/bin:/opt/pbs/sbin:${PATH}"

# Install runtime packages for the module, scheduler, broker, and gateway roles.
RUN dnf install -y --setopt=install_weak_deps=False \
      python3.13 python3.13-pip openldap cyrus-sasl-lib \
      postgresql17-server postgresql17-contrib \
      expat libedit tcl tk libical hwloc-libs \
      adcli krb5-workstation sssd-ad sssd-ldap sssd-tools realmd authselect openssh-server openssh-clients \
      java-11-amazon-corretto-headless \
      nginx openssl libcap \
      glibc-langpack-en libatomic shadow-utils procps-ng iproute hostname sudo util-linux findutils jq tar gzip which awscli-2 curl-minimal \
      rsync git vim-enhanced nano tmux \
  && dnf clean all \
  && ln -s vim /usr/bin/vi

# Install the session-manager broker, connection gateway, and web viewer from the
# supplied package context. This avoids a build-time dependency on a public host.
# The packages are fetched from unversioned CloudFront URLs, so each RPM must carry a
# signature from the committed NICE key, primary fingerprint
# 5B9E EBC8 6444 9701 F6CE 566A 11B5 C70A 170C 6114 (expires 2027-09-15; refresh the file
# from https://d1uj6qtbmh3dt5.cloudfront.net/NICE-GPG-KEY when NICE extends it and check
# the fingerprint is unchanged). The check uses a scratch RPM database holding only that
# key, and requires "signatures OK": plain rpm -K passes an unsigned package on its digests.
# The archive itself is unsigned; only the web viewer RPM inside it is installed.
# The broker's command line starts Java through sudo, which drops JAVA_TOOL_OPTIONS and with it the
# trust store roles/broker.sh builds, so it could never register the cluster's own key set. The
# sudoers line keeps that one variable, only for commands run as the broker's account.
COPY deployment/ecr/idea-control-plane/NICE-GPG-KEY /tmp/NICE-GPG-KEY
COPY --from=dcv-packages / /tmp/dcv-packages/
RUN set -eux; \
    case "${TARGETARCH:-}" in \
      amd64) A=x86_64 ;; \
      arm64) A=aarch64 ;; \
      *) echo "TARGETARCH must be amd64 or arm64 (build with buildx); got '${TARGETARCH:-}'" >&2; exit 1 ;; \
    esac; \
    for F in checksums.txt nice-dcv-session-manager-broker-amzn2023.noarch.rpm "nice-dcv-connection-gateway-amzn2023.${A}.rpm" "nice-dcv-amzn2023-${A}.tgz"; do \
      test -f "/tmp/dcv-packages/${F}" || { echo "dcv-packages is missing ${F}" >&2; exit 1; }; \
    done; \
    (cd /tmp/dcv-packages && sha256sum -c checksums.txt); \
    mkdir -p /tmp/dcv && tar -xzf "/tmp/dcv-packages/nice-dcv-amzn2023-${A}.tgz" -C /tmp/dcv --strip-components=1; \
    KEYDB=$(mktemp -d); rpmkeys --dbpath "$KEYDB" --import /tmp/NICE-GPG-KEY; \
    for R in /tmp/dcv-packages/nice-dcv-session-manager-broker-amzn2023.noarch.rpm "/tmp/dcv-packages/nice-dcv-connection-gateway-amzn2023.${A}.rpm" /tmp/dcv/nice-dcv-web-viewer-*.rpm; do \
      OUT=$(rpmkeys --dbpath "$KEYDB" --checksig "$R"); \
      case "$OUT" in *" signatures OK") ;; *) echo "not signed by the pinned NICE key: $OUT" >&2; exit 1 ;; esac; \
    done; \
    rpm --import /tmp/NICE-GPG-KEY; \
    dnf install -y /tmp/dcv-packages/nice-dcv-session-manager-broker-amzn2023.noarch.rpm; \
    dnf install -y "/tmp/dcv-packages/nice-dcv-connection-gateway-amzn2023.${A}.rpm"; \
    dnf install -y /tmp/dcv/nice-dcv-web-viewer-*.rpm; \
    rm -rf "$KEYDB" /tmp/dcv-packages /tmp/dcv /tmp/NICE-GPG-KEY; dnf clean all; \
    sed -i 's|> /dev/null|2>\&1|' /usr/share/dcv-session-manager-broker/bin/dcv-session-manager-broker.sh; \
    printf 'Defaults>dcvsmbroker env_keep += "JAVA_TOOL_OPTIONS"\n' > /etc/sudoers.d/dcv-broker-java; \
    chmod 440 /etc/sudoers.d/dcv-broker-java; visudo -cf /etc/sudoers.d/dcv-broker-java

FROM dcv-runtime

COPY --from=pbs /opt/pbs /opt/pbs

# Tools users had on the x86 host bastion and expect on the arm64 login node (vim and nano
# are in the package list above and vi links to vim; emacs, ~840 MB with its dependencies, is
# left to a site hook). uv comes as a pinned wheel for the build architecture; AL2023 packages no
# hdf5 (h5dump) for either.
ARG UV_VERSION=0.14.0
# PyPI's SHA-256 of that version's manylinux wheel for each build architecture; a new
# UV_VERSION needs both, or the install fails.
ARG UV_SHA256_AARCH64=48006965143d897c13ea391911db5611305bddbfb87cd3703ee5ffe72515a471
ARG UV_SHA256_X86_64=db600d1278ae358b79cad74f956e1e147a9d234303dbf67c2749bb9f0446bb66
RUN set -eux; \
    printf 'uv==%s --hash=sha256:%s --hash=sha256:%s\n' "${UV_VERSION}" "${UV_SHA256_AARCH64}" "${UV_SHA256_X86_64}" > /tmp/uv.txt; \
    python3.13 -m pip install --no-cache-dir --require-hashes --only-binary=:all: -r /tmp/uv.txt; \
    rm /tmp/uv.txt; \
    test -x /usr/local/bin/uv || ln -s "$(command -v uv)" /usr/local/bin/uv; \
    /usr/local/bin/uv --version

# neovim for the login node: AL2023 packages none, so the release tarball, pinned and
# checked against the digest GitHub records for each asset.
ARG TARGETARCH
ARG NVIM_VERSION=0.13.0
RUN set -eux; \
    case "${TARGETARCH:-}" in \
      amd64) A=x86_64; SUM=c5729f72f4e1928b5a986237f6b9e0751471724734389c3d6110dab857a805a0 ;; \
      arm64) A=arm64; SUM=2b7008f7f7dbf794b5d9e9a21422d629b4e46df98954b67eca1e0700c21f98b8 ;; \
      *) echo "TARGETARCH must be amd64 or arm64 (build with buildx); got '${TARGETARCH:-}'" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/nvim.tar.gz "https://github.com/neovim/neovim/releases/download/v${NVIM_VERSION}/nvim-linux-${A}.tar.gz"; \
    printf '%s  %s\n' "${SUM}" /tmp/nvim.tar.gz > /tmp/nvim.sha256; \
    sha256sum -c /tmp/nvim.sha256; \
    mkdir -p /opt/nvim; \
    tar -xzf /tmp/nvim.tar.gz -C /opt/nvim --strip-components=1 --no-same-owner; \
    ln -sf /opt/nvim/bin/nvim /usr/local/bin/nvim; \
    rm -f /tmp/nvim.tar.gz /tmp/nvim.sha256; \
    /usr/local/bin/nvim --version > /dev/null

# Build ideactl and include its pinned CDK CLI.
# The build uses the repository path expected by its resource-copy script.
ARG NODE_VERSION=26.15.1
# Node archive checksums for 26.15.1
RUN set -eux; \
    case "${TARGETARCH:-}" in \
      amd64) N=x64; SUM=1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd ;; \
      arm64) N=arm64; SUM=445cbe20f8dd106dabd470c81bcb0f7758684dac81dc2b68dffcb8af6de927b5 ;; \
      *) echo "TARGETARCH must be amd64 or arm64 (build with buildx); got '${TARGETARCH:-}'" >&2; exit 1 ;; \
    esac; \
    mkdir -p /usr/local/node; \
    curl -fsSL -o /tmp/node.tar.gz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${N}.tar.gz"; \
    printf '%s  %s\n' "${SUM}" /tmp/node.tar.gz > /tmp/node.sha256; \
    sha256sum -c /tmp/node.sha256; \
    tar -xzf /tmp/node.tar.gz -C /usr/local/node --strip-components=1 --no-same-owner; \
    rm -f /tmp/node.tar.gz /tmp/node.sha256

ENV PATH="/usr/local/node/bin:/opt/idea/ideactl/node_modules/.bin:${PATH}"
ENV CDK_DISABLE_CLI_TELEMETRY=true

# Keep runtime tools cached when only the application bundle changes.
ARG IDEA_VERSION
# Install all module packages from the release bundle. The selected role runs at startup.
# Third-party packages come only from the lock: every pin hashed, nothing resolved beyond it. The
# lock's setuptools (hashed) goes in first; every source archive, the lock's source-only pins and
# the module archives, is then built with it and no isolated build environment, so pip fetches
# nothing the lock does not name. A source pin whose build needs anything the image lacks fails
# the build (--check-build-dependencies) rather than fetch it. pip check fails the build if the
# lock misses a runtime requirement. python-ldap goes in first from the ldap-wheel stage, so the
# lock install finds its pin satisfied.
COPY --from=ldap-wheel /wheels /tmp/wheels
RUN --mount=type=bind,source=deployment/ecr/idea-control-plane/all-${IDEA_VERSION}.tar.gz,target=/tmp/release.tar.gz \
    set -eux; \
    python3.13 -m pip install --no-cache-dir --no-deps --no-index /tmp/wheels/python_ldap-*.whl; \
    mkdir -p /tmp/release; \
    tar -xzf /tmp/release.tar.gz -C /tmp/release; \
    for MODULE in idea-cluster-manager idea-virtual-desktop-controller idea-scheduler; do \
      APP_NAME="${MODULE#idea-}"; \
      PKG="/tmp/idea/${MODULE}"; \
      mkdir -p "${PKG}"; \
      tar -xf "/tmp/release/${MODULE}-${IDEA_VERSION}.tar.gz" -C "${PKG}"; \
      awk '/^setuptools==/{p=1} p{print; if ($0 !~ /\\$/) exit}' "${PKG}/requirements.txt" > /tmp/setuptools.txt; \
      grep -q -- '--hash=sha256:' /tmp/setuptools.txt; \
      python3.13 -m pip install --no-cache-dir --require-hashes --no-deps -r /tmp/setuptools.txt; \
      python3.13 -m pip install --no-cache-dir --require-hashes --no-deps --no-build-isolation --check-build-dependencies -r "${PKG}/requirements.txt"; \
      python3.13 -m pip install --no-cache-dir --no-deps --no-build-isolation --check-build-dependencies "${PKG}"/*-lib.tar.gz; \
      mkdir -p "${IDEA_APP_DEPLOY_DIR}/${APP_NAME}"; \
      cp -R "${PKG}/resources" "${IDEA_APP_DEPLOY_DIR}/${APP_NAME}/"; \
      if [ -d "${PKG}/webapp" ]; then cp -R "${PKG}/webapp" "${IDEA_APP_DEPLOY_DIR}/${APP_NAME}/"; fi; \
    done; \
    python3.13 -m pip check; \
    rm -rf /tmp/release /tmp/idea /tmp/wheels /tmp/setuptools.txt /root/.cache/pip; \
    install -d -m 0750 "${IDEA_APP_DEPLOY_DIR}/logs"

# Overlay the gateway web resources.
ADD deployment/ecr/idea-control-plane/idea-dcv-connection-gateway-${IDEA_VERSION}.tar.gz /tmp/idea-gateway/
RUN cp -a /tmp/idea-gateway/static_resources/. /usr/share/dcv/www/ && rm -rf /tmp/idea-gateway /tmp/idea

COPY IDEA_VERSION.txt /idea-build/IDEA_VERSION.txt
COPY source/idea/ideactl/resources /idea-build/source/idea/ideactl/resources
# scripts/copy-resources.mjs stages this tree into dist/resources/bootstrap.
COPY source/idea/idea-bootstrap /idea-build/source/idea/idea-bootstrap
COPY source/idea/ideactl/package.json source/idea/ideactl/package-lock.json source/idea/ideactl/tsconfig.json source/idea/ideactl/cdk.json /idea-build/source/idea/ideactl/
COPY source/idea/ideactl/src /idea-build/source/idea/ideactl/src
COPY source/idea/ideactl/scripts /idea-build/source/idea/ideactl/scripts
# npm (and its bundled packages) comes inside the Node archive; nothing in the image runs it after
# this build, so the same layer removes it.
RUN set -eux; \
    cd /idea-build/source/idea/ideactl; \
    npm ci; \
    npm run build; \
    npm prune --omit=dev; \
    npm cache clean --force; \
    rm -rf /usr/local/node/lib/node_modules/npm /usr/local/node/lib/node_modules/corepack \
      /usr/local/node/bin/npm /usr/local/node/bin/npx /usr/local/node/bin/corepack /root/.npm; \
    find node_modules -type f -name '*.d.ts' -delete; \
    mkdir -p /opt/idea; \
    mv /idea-build/source/idea/ideactl /opt/idea/ideactl; \
    rm -rf /idea-build; \
    cd /opt/idea/ideactl; \
    node /opt/idea/ideactl/dist/src/cli/main.js about

COPY LICENSE.txt NOTICE.txt THIRD_PARTY_LICENSES.txt /opt/idea/licenses/
COPY deployment/ecr/idea-control-plane/nginx.conf /etc/nginx/conf.d/default.conf
COPY deployment/ecr/idea-control-plane/entrypoint.sh /opt/idea/entrypoint.sh
COPY deployment/ecr/idea-control-plane/roles /opt/idea/roles
COPY source/idea/idea-bootstrap/common/terminal_host.py /opt/idea/roles/terminal_host.py
COPY deployment/ecr/idea-control-plane/ideactl.sh /usr/local/bin/ideactl
# The scheduler runs license checks as this account, as hosts do (idea_service_account.jinja2);
# a system id, so the user sync keeps it.
RUN chmod +x /opt/idea/entrypoint.sh /opt/idea/roles/*.sh /usr/local/bin/ideactl \
  && useradd --system --no-create-home --shell /sbin/nologin ideaserviceaccount

# The base image pins dnf to its AL2023 release, so a package fixed in a later release stays out
# until the digest moves, and sshd on this image faces the internet. Take the newest OpenSSH and
# every security update from the latest release. A build passes a new value each run: the
# layer cache would otherwise keep the first answer. The release workflow then fails an image
# whose OpenSSH is behind.
# The same layer then clears every set-id bit except pbs_iff's and sudo's (roles/setid_strip.sh)
# and enables hybrid ML-KEM TLS 1.3 groups in OpenSSL's system crypto policy, because AL2023
# ships OpenSSL 3.5 with ML-KEM support but pins Groups in opensslcnf.config without it.
# Both come after the upgrade, which reinstalls packages with their packaged files and modes.
ARG IDEA_PACKAGE_REFRESH=local
RUN set -eux; \
    echo "package refresh ${IDEA_PACKAGE_REFRESH}"; \
    dnf upgrade -y --releasever=latest 'openssh*'; \
    dnf upgrade -y --releasever=latest --security; \
    dnf clean all; \
    if ! grep -Eq '^Groups = .*X25519MLKEM768' /etc/crypto-policies/back-ends/opensslcnf.config; then \
      sed -i -E 's|^Groups = |Groups = *X25519MLKEM768:SecP256r1MLKEM768:SecP384r1MLKEM1024:|' /etc/crypto-policies/back-ends/opensslcnf.config; \
    fi; \
    grep -Eq '^Groups = .*X25519MLKEM768' /etc/crypto-policies/back-ends/opensslcnf.config; \
    /opt/idea/roles/setid_strip.sh --build /; \
    test -u /usr/bin/sudo; \
    test -u /opt/pbs/sbin/pbs_iff

# module 8443; broker 8444/8445/8446 client/agent/gateway and 47100/47500 between brokers;
# gateway 8443 web and QUIC and 8989 health.
EXPOSE 22 8443 8444 8445 8446 8989 47100 47500

ENTRYPOINT ["/opt/idea/entrypoint.sh"]
