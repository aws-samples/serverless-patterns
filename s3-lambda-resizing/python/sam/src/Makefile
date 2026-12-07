.PHONY: build-ResizerFunction

# SAM custom build for the resizer function.
#
# The target name must be build-<FunctionLogicalId> (build-ResizerFunction).
# SAM runs this from the CodeUri directory (src/) and passes ARTIFACTS_DIR,
# the folder it zips and uploads.
#
# Pillow ships a compiled wheel for each platform, so the install has to target
# the function's Linux architecture rather than the machine running the build.
# pip's --platform flag does that without needing Docker. Keep the values in
# step with the Architectures and Runtime properties in template.yaml.
#
# Pillow 13 publishes manylinux_2_28 wheels. The older manylinux2014 tag maps to
# glibc 2.17 and does not match them, so asking for it would silently hold the
# pattern back to Pillow 12. Lambda runs on Amazon Linux 2023 (glibc 2.34).
build-ResizerFunction:
	python3 -m pip install \
		-r requirements.txt \
		--platform manylinux_2_28_x86_64 \
		--python-version 3.14 \
		--implementation cp \
		--only-binary=:all: \
		--target "$(ARTIFACTS_DIR)"
	cp *.py "$(ARTIFACTS_DIR)"
# --only-binary makes pip fail rather than build from source, so a missing wheel
# is already caught above. This checks that the wheel that landed is the Linux
# one, in case the flags are ever edited out of step with template.yaml.
	@ls "$(ARTIFACTS_DIR)"/PIL/*x86_64-linux-gnu.so >/dev/null 2>&1 \
		|| { echo "ERROR: no Linux x86_64 Pillow wheel in the build. Check the --platform and --python-version flags against Runtime and Architectures in template.yaml."; exit 1; }
