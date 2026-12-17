## Purpose
Living spec of the light-gate fixture: the scenario IDs use the project prefix from openspec/ozea.json.

## Requirements

### Requirement: Package check
The system SHALL show a package as checked only after every piece was scanned.

#### Scenario: GM-EXP-001 every piece scanned
- **Origin**: EX-1
- **WHEN** the operator scans every piece of the package
- **THEN** the package is shown as checked
