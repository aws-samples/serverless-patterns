.PHONY: build-ResizerFunction

# SAM custom build for the resizer function.
#
# The target name must be build-<FunctionLogicalId> (build-ResizerFunction).
# SAM runs this from the CodeUri directory (src/) and passes ARTIFACTS_DIR,
# the folder it zips and uploads.
#
# sharp ships a prebuilt binary for each platform, so the install has to target
# the function's Linux architecture rather than the machine running the build.
# The --os, --cpu and --libc flags do that without needing Docker. Keep them in
# step with the Architectures property in template.yaml.
# See https://sharp.pixelplumbing.com/install/#cross-platform
build-ResizerFunction:
	cp *.js package.json "$(ARTIFACTS_DIR)"
	npm install --prefix "$(ARTIFACTS_DIR)" \
		--os=linux --cpu=x64 --libc=glibc \
		--omit=dev --no-package-lock
# An npm that does not recognise --os, --cpu or --libc warns and carries on with
# a zero exit code, which would install the build machine's own binary and leave
# a package that only fails once it is running on Lambda. Fail the build here
# instead. Keep the package name in step with the --cpu and --libc flags above.
	@test -d "$(ARTIFACTS_DIR)/node_modules/@img/sharp-linux-x64" \
		|| { echo "ERROR: @img/sharp-linux-x64 is missing from the build. Upgrade to npm 10 or later, which supports the --os, --cpu and --libc flags."; exit 1; }
# Lambda does not support symbolic links inside a deployment package, and the
# npm command line shims in .bin are not needed at run time.
	rm -rf "$(ARTIFACTS_DIR)/node_modules/.bin"
