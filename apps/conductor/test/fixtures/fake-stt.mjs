#!/usr/bin/env node
// A stand-in speech-to-text command for tests: the "audio" is the spoken text itself, and a
// word written as [?word] is one the recogniser was unsure of.
import { readFileSync } from 'node:fs'

const said = readFileSync(process.argv[2], 'utf8')
const words = said
  .split(/\s+/)
  .filter(Boolean)
  .map((word) => {
    const unsure = /^\[\?(.+)\]$/.exec(word)
    return { word: unsure ? unsure[1] : word, probability: unsure ? 0.2 : 0.95 }
  })
process.stdout.write(JSON.stringify({ text: words.map((w) => w.word).join(' '), words }))
