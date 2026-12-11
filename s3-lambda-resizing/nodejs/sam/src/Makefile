.PHONY: build-ResizerFunction

# The CPU to install sharp's binary for. Keep this in step with Architectures in
# template.yaml: x64 goes with x86_64, and arm64 goes with arm64.
SHARP_CPU ?= x64

# SAM custom build for the resizer function.
#
# The target name must be build-<FunctionLogicalId> (build-ResizerFunction).
# SAM runs this from the CodeUri directory (src/) and passes ARTIFACTS_DIR,
# the folder it zips and uploads.
#
# sharp ships a prebuilt binary for each platform, so the install has to target
# the function's Linux architecture rather than the machine running the build.
# The --os, --cpu and --libc flags do that without needing Docker.
# See https://sharp.pixelplumbing.com/install/#cross-platform
build-ResizerFunction:
	cp *.js package.json "$(ARTIFACTS_DIR)"
	npm install --prefix "$(ARTIFACTS_DIR)" \
		--os=linux --cpu=$(SHARP_CPU) --libc=glibc \
		--omit=dev --no-package-lock
# An npm that does not recognise --os, --cpu or --libc warns and carries on with
# a zero exit code, which would install the build machine's own binary and leave
# a package that only fails once it is running on Lambda. Fail the build here
# instead.
	@test -d "$(ARTIFACTS_DIR)/node_modules/@img/sharp-linux-$(SHARP_CPU)" \
		|| { echo "ERROR: @img/sharp-linux-$(SHARP_CPU) is missing from the build. Check that SHARP_CPU above matches Architectures in template.yaml, and that npm is version 10 or later, which is what supports the --os, --cpu and --libc flags."; exit 1; }
# Lambda does not support symbolic links inside a deployment package, and the
# npm command line shims in .bin are not needed at run time.
	rm -rf "$(ARTIFACTS_DIR)/node_modules/.bin"
