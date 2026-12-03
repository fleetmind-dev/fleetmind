#!/usr/bin/env node
// A stand-in text-to-speech command for tests: writes "SPOKEN:<text>" as the audio file.
import { readFileSync, writeFileSync } from 'node:fs'

writeFileSync(process.argv[2], `SPOKEN:${readFileSync(0, 'utf8')}`)
