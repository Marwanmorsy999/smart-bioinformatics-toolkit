# Recovery of the first live staging MAFFT submission

This one-time recovery references the existing live staging execution; it must not upload or submit another MAFFT job.

- Original application run: `run_ad1bcd58a4df8ad7`
- Existing Galaxy history: `11ac94870d0bb33a3ba34b64adc1aa2d`
- Existing MAFFT provider job: `4838ba20a6d867657c073755a8207b98`
- Original FASTA SHA-256: `eea2c33d562187dbb72a976160b355a8780944b101cecefeb98770a6645a00ea`

The preceding live run verified server-side Galaxy capability discovery (MAFFT 7.526+galaxy2 and IQ-TREE 3.1.4+galaxy1), passed the human approval/consent gate, and recorded a successful upload. It returned a 502 only because its MAFFT poll window elapsed with the job in a non-terminal state.

The recovery test polls the existing MAFFT job read-only. If it is terminal-success, it calls the normal UI resume path with that exact provider job and history, which reuses the alignment and continues to IQ-TREE. If the provider job is still running, it makes no workflow submission. It never uploads the FASTA again or resubmits MAFFT.
