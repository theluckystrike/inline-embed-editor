# Architecture

## Overview

All parsing, slicing, and diff previews run locally inside Obsidian with zero network requests.

## Storage

Changes write back to source files atomically through `vault.process`.
