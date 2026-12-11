.PHONY: build-ResizerFunction

# The wheel architecture and Python version to install Pillow for. Keep these in
# step with Architectures and Runtime in template.yaml. Note that the wheel name
# for Graviton is aarch64, while Lambda calls that architecture arm64:
#
#   Architectures: x86_64  ->  WHEEL_ARCH = x86_64
#   Architectures: arm64   ->  WHEEL_ARCH = aarch64
#
WHEEL_ARCH ?= x86_64
PYTHON_VERSION ?= 3.14

# SAM custom build for the resizer function.
#
# The target name must be build-<FunctionLogicalId> (build-ResizerFunction).
# SAM runs this from the CodeUri directory (src/) and passes ARTIFACTS_DIR,
# the folder it zips and uploads.
#
# Pillow ships a compiled wheel for each platform, so the install has to target
# the function's Linux architecture rather than the machine running the build.
# pip's --platform flag does that without needing Docker.
#
# Pillow 13 publishes manylinux_2_28 wheels. The older manylinux2014 tag maps to
# glibc 2.17 and does not match them, so asking for it would silently hold the
# pattern back to Pillow 12. Lambda runs on Amazon Linux 2023 (glibc 2.34).
build-ResizerFunction:
	python3 -m pip install \
		-r requirements.txt \
		--platform manylinux_2_28_$(WHEEL_ARCH) \
		--python-version $(PYTHON_VERSION) \
		--implementation cp \
		--only-binary=:all: \
		--target "$(ARTIFACTS_DIR)"
	cp *.py "$(ARTIFACTS_DIR)"
# --only-binary makes pip fail rather than build from source, so a missing wheel
# is already caught above. This checks that the wheel that landed is built for
# the architecture asked for, in case WHEEL_ARCH and template.yaml drift apart.
	@ls "$(ARTIFACTS_DIR)"/PIL/*$(WHEEL_ARCH)-linux-gnu.so >/dev/null 2>&1 \
		|| { echo "ERROR: no Linux $(WHEEL_ARCH) Pillow wheel in the build. Check that WHEEL_ARCH and PYTHON_VERSION above match Architectures and Runtime in template.yaml."; exit 1; }
