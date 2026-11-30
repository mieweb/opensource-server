.DEFAULT_GOAL := help

PREFIX  ?= /opt/opensource-server
DESTDIR ?= /

PKG_NAME := opensource-docs
SITE_DEST := $(DESTDIR)$(PREFIX)/mie-opensource-landing/site

STAGE := $(CURDIR)/.pkg/buildroot

.PHONY: help deps skill-archive build dev test install deb rpm apk package clean

help:
	@echo "mie-opensource-landing — builds the opensource-docs package."
	@echo ""
	@echo "Targets:"
	@echo "  deps     install dependencies (uv sync)"
	@echo "  build    build the documentation site (zensical build)"
	@echo "  install  stage the site into DESTDIR (default /)"
	@echo "  dev      run the live-reloading docs server (zensical serve)"
	@echo "  test     run tests (none; the docs site is validated by build)"
	@echo "  deb      build the .deb package"
	@echo "  rpm      build the .rpm package"
	@echo "  apk      build the .apk package"
	@echo "  clean    remove the staging dir, build output and built packages"
	@echo "  help     show this message"
	@echo ""
	@echo "Variables: PREFIX (default /opt/opensource-server), DESTDIR (default /)."

deps:
	uv sync --frozen

skill-archive: deps
	cd docs/skills && uv run --frozen python -m zipfile -c mieweb-os.zip mieweb-os

build: skill-archive
	# Environment-dependent Manager links must be rendered for this installation.
	uv run --frozen zensical build --clean
	# Serve the installable Markdown and its relative resources alongside the rendered guide.
	cp -R docs/skills/mieweb-os site/skills/

dev: skill-archive
	uv run zensical serve

# No test suite; the site is validated by `build` (zensical build fails on
# broken config/references). Kept as a no-op so the repo-wide `make test`
# loop stays uniform.
test:

install: build
	install -d $(SITE_DEST)
	cp -a site/. $(SITE_DEST)/

PACKAGER ?= deb
package:
	rm -rf $(STAGE)
	$(MAKE) install DESTDIR=$(STAGE) PREFIX=$(PREFIX)
	fpm -s dir -t $(PACKAGER) -v "$$(../package-version $(PACKAGER))" \
		-C $(STAGE) -p $(CURDIR) -f

deb:
	$(MAKE) package PACKAGER=deb
rpm:
	$(MAKE) package PACKAGER=rpm
apk:
	$(MAKE) package PACKAGER=apk

clean:
	rm -rf $(STAGE) site .venv docs/skills/mieweb-os.zip
	rm -f *.deb *.rpm *.apk
