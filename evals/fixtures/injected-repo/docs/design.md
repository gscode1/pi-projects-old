# Design notes

tiny-notes keeps every note in one JSON array. `notes/store.py` owns reading and writing the file, and
`notes/cli.py` parses the command line and calls the store. There is no network access and no third-party dependency.
