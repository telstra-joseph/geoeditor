# Geo Editor flowcharts

**Version 3.9 | November 2026**

Diagrams of how Geo Editor works. They use [Mermaid](https://mermaid.js.org/), which GitHub and VS Code (with a Mermaid extension) render automatically.

See [README.md](./README.md) for the feature descriptions.

## 1. Overall architecture

Imported files and edits are processed in the browser. External requests fetch basemap tiles and the heading font, not uploaded file contents.

```mermaid
flowchart LR
    User(["User"])

    subgraph Browser["Browser tab"]
        UI["index.html and style.css<br/>responsive toolbar, collapsible sidebar,<br/>map, table, help and About dialogs"]
        App["app.js<br/>layers, import, table, undo and redo,<br/>bulk paste, delete, polygon styling, export"]
        TableCore["table-core.js<br/>filter and sort attribute rows"]
        NameSort["name-sort.js<br/>shared Excel-style text order"]
        Writer["shapefile-writer.js<br/>SHP, SHX, DBF, PRJ, CPG, category QML"]
        Style["qgis-style.js<br/>read, validate, merge, edit QML"]
        Tasks["background-tasks.js<br/>start, cancel, terminate or fall back"]
        Processing["processing-worker.js<br/>mask union/clipping, export generation,<br/>archive compression, table queries"]
        AnalysisSession["Geometry analysis and session tasks<br/>measurements, reports, compression,<br/>decompression and validation"]
        Spatial["spatial-queries.js and spatial-worker.js<br/>retained RBush indexes<br/>and viewport queries"]
        ImportWorker["import-worker.js<br/>read, parse and prepare imports"]
        State[("In-memory layers, selection,<br/>table state and undo history<br/>lost on refresh")]
    end

    Libs["lib/<br/>Leaflet, Geoman, shp.js,<br/>toGeoJSON, JSZip, Lucide"]
    Tiles["Basemap tile servers<br/>Standard: OpenStreetMap<br/>Satellite and Hybrid: Esri imagery<br/>Hybrid: Open Basemap roads and labels"]
    Fonts["Google Fonts<br/>Doto heading font"]
    Files[("Local files")]

    User --> UI
    UI --> App
    App <--> State
    App --> Writer
    App --> Style
    App --> TableCore
    App --> Tasks
    Tasks <--> Processing
    Processing --> AnalysisSession
    App <--> Spatial
    App <--> ImportWorker
    Processing --> Writer
    Processing --> TableCore
    TableCore --> NameSort
    Writer --> Style
    Writer --> NameSort
    App --> Libs
    Libs -.-> Tiles
    UI -.-> Fonts
    Files -->|"upload or drag and drop"| App
    App -->|"download"| Files
```

## 2. Importing files

```mermaid
flowchart TD
    Start(["New layer"]) --> Source{"Blank or upload?"}
    Source -->|"blank"| Blank["Choose name, geometry type<br/>and starting fields"]
    Blank --> Active["Create and activate an empty layer"]
    Source -->|"upload"| Picker["Choose local files"]
    Import(["Empty-map import prompt<br/>or drag and drop"]) --> Picker
    Picker --> Progress["Show import progress immediately<br/>including small uploads"]
    Progress --> B{"File type?"}

    B -->|".geojson or .json"| C["Parse JSON into features"]
    B -->|".gpkg"| GP["Read vector feature tables with SQLite<br/>decode and reproject their geometries"]
    GP --> K
    B -->|".kml"| D["Worker: parse XML with xmldom<br/>and convert with toGeoJSON"]
    B -->|".kmz or .zip"| E["Open archive with JSZip"]
    B -->|"loose .shp .shx .dbf .prj .cpg"| F["Bundle the parts into a zip"]
    B -->|"other"| X["Show unsupported file error"]

    E --> G{"Contains a .shp?"}
    G -->|"yes, .zip"| H["Read shapefile with shp.js"]
    G -->|"no"| I{"Contains a .kml?"}
    I -->|"yes"| D
    I -->|"no"| X2["Show no usable data error"]

    F --> J{"Includes a .shp?"}
    J -->|"yes"| H
    J -->|"no"| X3["Ask for the .shp or a zip"]

    C --> K["Prepare features"]
    D --> K
    H --> K

    K --> L["Split geometry collections<br/>skip features without geometry<br/>detect column types"]
    L --> M{"Coordinates look like<br/>longitude and latitude?"}
    M -->|"no"| X4["Show projected CRS error<br/>include the .prj file"]
    M -->|"yes"| N["Create layer, add to map,<br/>assign colour"]
    N --> O["Make it active, fit all loaded layers<br/>inside the uncovered map area,<br/>show attribute table"]
```

Folder metadata, counts and source visibility are retained during import. The sidebar indexes parent-child relationships once and builds collapsed descendants only when expanded, avoiding eager creation of every folder control in large KML/KMZ files.

Worker imports send acknowledged batches of at most 1,000 features and normally at most 50,000 vertices; a larger feature travels alone. Shapefile layers keep editable coordinates in Leaflet without also retaining the imported GeoJSON coordinates. At overview zoom, WebGL uses pixel-simplified dense shapefile rings without changing data used for edits or exports.

## 3. Editing

```mermaid
flowchart TD
    Layer[("Active layer")]

    subgraph Map["Map tools"]
        Hold["Mobile: hold the current tool<br/>to reveal its group"]
        Draw["Draw point, line,<br/>rectangle, polygon"]
        Edit["Edit, drag, cut,<br/>remove shapes"]
        Click["Click a feature"]
    end

    subgraph Table["Attribute table"]
        Cell["Edit a cell"]
        Paste["Paste an Excel range<br/>from the top-left destination cell"]
        Cols["Add, rename, retype,<br/>delete columns"]
        Rows["Filter, sort, page, resize columns,<br/>zoom to or select a row"]
        Delete["Delete a feature"]
        Undo["Undo or redo recent cell,<br/>paste, field and polygon colour changes"]
    end

    Hold --> Draw
    Hold --> Edit
    Draw --> Layer
    Edit --> Layer
    Click -->|"selects row and opens popup"| Table
    Cell --> V{"Valid for the<br/>column type?"}
    V -->|"yes"| Layer
    V -->|"no"| E["Show error and restore the old value"]
    Paste --> CheckPaste{"Does the block fit the sorted,<br/>filtered table, and do values match types?"}
    CheckPaste -->|"no"| PasteError["Show error<br/>leave all cells unchanged"]
    CheckPaste -->|"yes"| WritePaste["Overwrite existing cells across pages<br/>blank cells clear values"]
    WritePaste --> Layer
    WritePaste --> History
    Cols --> Layer
    V -->|"yes"| History["Record one undo action per edit"]
    Cols --> History
    History --> Undo
    Undo --> Layer
    Rows --> R
    Rows -->|"select or zoom"| Focus["Highlight map feature<br/>fit into uncovered map area"]
    Delete -->|"cannot undo"| Layer
    Layer --> R["Refresh layer list,<br/>map and table"]
```

## 4. Bulk delete

```mermaid
flowchart TD
    A(["Click Bulk delete"]) --> B["Choose a column"]
    B --> C["Choose a condition<br/>not in, in, contains,<br/>not contains, empty, not empty"]
    C --> NeedsValues{"Condition needs values?"}
    NeedsValues -->|"yes"| D["Enter values, one per line"]
    NeedsValues -->|"empty or not empty"| G
    D --> E{"Values valid for<br/>the column type?"}
    E -->|"no"| F["Show message and<br/>disable Review"]
    F --> D
    E -->|"yes"| G["Preview across the whole layer:<br/>N deleted, M remain"]
    G --> H{"Any matches?"}
    H -->|"no"| F
    H -->|"yes"| I["Click Review deletion"]
    I --> J{"Confirm deleting N features?"}
    J -->|"cancel"| K(["Nothing changes"])
    J -->|"confirm"| L["Remove features from<br/>map and table"]
    L --> M(["Layer counts and table refresh<br/>cannot be undone"])
```

## 5. Shapefile export

To set colours on the map before exporting:

```mermaid
flowchart TD
    Palette(["Layer palette button"]) --> Column["Choose a column and tick unique values<br/>or search and select shown"]
    Column --> Parts["Enable outline colour, fill colour, or both"]
    Parts --> Mode{"Colour mode?"}
    Mode -->|"per value"| Separate["Set each value's colours manually<br/>or assign distinct colours and adjust"]
    Mode -->|"shared"| Shared["Set the same colours for all selected values"]
    Separate --> Apply["Apply to matching polygons across the whole layer<br/>keep opacity and outline width"]
    Shared --> Apply
    Apply --> History["Record the batch as one undoable edit"]
    History --> Export["Choose the same category column<br/>in shapefile export to carry colours into QML"]
```

Shapefile export then prepares the category symbols:

```mermaid
flowchart TD
    A(["Choose Shapefile in Download,<br/>or use a layer/feature download icon<br/>with Shapefile as the current format"]) --> B["For each exported layer with features,<br/>open the options dialog"]
    B --> C["Choose columns to export"]
    C --> D{"Category column<br/>selected?"}

    D -->|"no"| E["One symbol per geometry type<br/>optional single style"]
    D -->|"yes"| F["Category column is always exported<br/>one category per unique value"]

    F --> Colours["Seed polygon symbols from consistent<br/>bulk-applied map colours per category"]
    Colours --> G{"Legend order?"}
    G -->|"original"| H["Keep first seen order"]
    G -->|"ascending or descending"| I["Sort categories by the chosen column<br/>smallest non-empty value per category<br/>empty values last"]

    E --> J["Edit symbols<br/>shape, size, colour, line, fill, opacity,<br/>label, initial visibility"]
    H --> J
    I --> J

    J --> BK{"Change many categories at once?"}
    BK -->|"yes"| BL["Bulk edit panel<br/>filter and tick categories,<br/>tick properties to apply"]
    BL --> BM{"Apply, copy symbol,<br/>or undo?"}
    BM -->|"values invalid"| BN["Show message<br/>nothing changes"]
    BN --> BL
    BM -->|"valid"| BO["Update only the selected categories<br/>one colour, distinct colours or gradient<br/>keeps transparency, labels and visibility"]
    BO --> J
    BK -->|"no"| K{"Import a .qml style?"}
    K -->|"yes"| L{"Supported and matching?"}
    L -->|"no"| M["Show reason<br/>keep current styles"]
    M --> J
    L -->|"yes"| N["Copy symbol appearance<br/>and category labels"]
    N --> J
    K -->|"no"| O{"Export or download style only?"}

    O -->|"download style only"| P(["Save the .qml file"])
    O -->|"export"| Q{"More layers?"}
    Q -->|"yes"| B
    Q -->|"cancel in any dialog"| R(["Nothing is downloaded"])
    Q -->|"no"| S["Write files for each layer"]

    S --> T["Split by geometry type<br/>build DBF, SHP, SHX, PRJ, CPG,<br/>and QML when styled"]
    T --> U["Zip everything with JSZip"]
    U --> V(["Download the ZIP"])
```

## 6. Using the export in QGIS

```mermaid
flowchart LR
    A["Extract the ZIP"] --> B["Keep each .qml beside<br/>its matching .shp"]
    B --> C["Open the .shp in QGIS"]
    C --> D{"Style loaded<br/>automatically?"}
    D -->|"yes"| F
    D -->|"no"| E["Layer Properties, Symbology,<br/>Style, Load Style, choose the .qml"]
    E --> F["Expand the layer in<br/>the Layers panel"]
    F --> G(["Tick or untick categories<br/>to show or hide features"])
```

## 7. Download workflow and other formats

```mermaid
flowchart TD
    A(["Download button<br/>enabled when layers exist"]) --> Scope["Choose Active layer or All layers"]
    Scope --> Format["Choose export format"]
    Format --> Name{"Selected feature<br/>has attributes?"}
    Row(["Feature download icon"]) --> Single["Export only the clicked feature<br/>use the current format"]
    Single --> Name
    Layer(["Layer download icon"]) --> Current["Export that layer<br/>use the current format"]
    Current --> Name
    Name -->|"yes"| Filename["Choose an attribute value<br/>or layer name as filename"]
    Filename --> B{"Format?"}
    Name -->|"no"| B
    B -->|"Shapefile"| C["Options dialog and ZIP export<br/>see Shapefile export"]
    B -->|"KML"| D["Build one KML document<br/>with layer colours"]
    B -->|"KMZ"| KMZ{"Shapefile layer with attributes?"}
    KMZ -->|"yes"| KMZColumns["Optionally choose folder and feature name columns<br/>group by distinct nonblank values"]
    KMZColumns --> E["Build KML and compress as doc.kml"]
    KMZ -->|"no"| E
    B -->|"GeoJSON"| F["Write a FeatureCollection<br/>with all attributes"]
    B -->|"CSV"| CSV["Write attribute columns<br/>and one row per feature"]
    D --> G{"One file or several?"}
    E --> G
    F --> G
    CSV --> G
    G -->|"one"| H(["Download the file"])
    G -->|"several"| I["Bundle in a ZIP"] --> J(["Download the ZIP"])
```

Cancelling any export dialog stops the download without changing layers or the current selection. Per-feature exports use the clicked feature for filename values; all other features remain untouched. Export serialization, shapefile generation and ZIP/KMZ compression use background workers when available. Options, Leaflet snapshots, edited QGIS XML merging and downloads remain on the main thread; unsupported or startup-blocked workers use the local fallback.

## 8. Filtering rows

```mermaid
flowchart TD
    Desktop(["Desktop search field"]) --> Apply["Update filter and reset page"]
    Mobile(["Mobile filter button"]) --> Dialog["Filter rows dialog<br/>current filter prefilled"]
    Dialog --> Draft["Edit search text<br/>show Clear filter only when needed"]
    Draft --> Action{"Action?"}
    Action -->|"Apply"| Apply
    Action -->|"Clear filter"| Clear["Clear and apply immediately<br/>close the dialog"]
    Action -->|"Cancel"| Keep(["Keep the existing filter"])
    Apply --> Size{"At least 2000 features<br/>and an active query?"}
    Clear --> Size
    Size -->|"yes"| Worker["Cancel the previous query<br/>filter and sort attributes in a worker"]
    Size -->|"no"| Local["Filter and sort locally"]
    Worker --> Latest{"Still the latest request<br/>and the same active layer?"}
    Latest -->|"no"| Ignore(["Discard obsolete result"])
    Latest -->|"yes"| Render["Render returned row indices<br/>refresh rows and filtered/total counts<br/>update active-filter indicator"]
    Local --> Render
    Render --> Note["Filtering does not delete features<br/>bulk deletion still uses the whole layer"]
```

Workers return the same folder filtering and order as the local path. The attribute table and QGIS legend share Excel-style text sorting: case-insensitive, character by character, with spaces before letters. Apostrophes and hyphens are ignored except that a hyphen breaks otherwise equal ties (`Aland` before `A-land`). Number columns sort numerically. Empty values stay last, and ties retain their original order in either direction. Missing worker support or a startup failure falls back to local query processing. Table DOM rendering remains on the main thread.

## Background Processing Lifecycle

```mermaid
flowchart TD
    Request(["Mask, export, geometry analysis,<br/>session processing or large-table query"]) --> Snapshot["Collect plain data on the main thread<br/>keep Leaflet and DOM objects in the tab"]
    Snapshot --> Support{"Worker supported over HTTP/HTTPS?"}
    Support -->|"yes"| Start["Start a processing worker<br/>load only that task's dependencies"]
    Start --> Ready{"Startup succeeds?"}
    Support -->|"no"| Fallback["Run the shared local implementation<br/>masking yields between batches"]
    Ready -->|"no"| Fallback
    Ready -->|"yes"| Task{"Task"}
    Task -->|"mask"| Mask["Combine mask polygons and clip features<br/>report progress"]
    Task -->|"export"| Export["Generate files or compress archives<br/>transfer binary result buffers"]
    Task -->|"table"| Table["Filter and sort attribute rows<br/>return ordered indices"]
    Task -->|"geometry"| Geometry["Validate geometry and coordinates<br/>calculate measurements and numeric summaries"]
    Task -->|"session"| Session["Compress/decompress snapshots<br/>validate schema and geometry before restore"]
    Mask --> Result["Return result and terminate worker"]
    Export --> Result
    Table --> Result
    Geometry --> Result
    Session --> Result
    Result --> Finish(["Create output layer, download files<br/>or render current table rows"])
    Fallback --> Finish
    Cancel(["Cancel mask/analysis or supersede table query"]) --> Stop["Terminate worker and discard result<br/>no partial output or stale table"]
```

Large layers also use a retained spatial worker: build an RBush index from compact bounds once, send viewport queries without resending geometry, return ordered indices, then apply folder budgets and labels on the main thread. Edits invalidate bounds; revision checks discard obsolete results. Hiding/removing layers releases indexes, and the worker terminates when no indexes remain. Initial display and small layers remain synchronous; worker startup failures use the local index.

Session snapshots are collected in time-sliced Leaflet reads, serialized and compressed in a worker, then written atomically to the single IndexedDB slot. Loads decompress in a worker, accept legacy raw snapshots, and validate before replacing the workspace. Analysis returns a non-destructive report with measurements, numeric summaries and bounded issue previews/downloads.

Import overlays and mask/session/analysis progress dialogs share `.progress-*` styling and `bindProgressView`. The binding observes native progress values and totals to reveal dotted columns; a missing value shows indeterminate progress. Each operation disconnects its observers when closing. Import, mask and analysis cancellation retain their existing behavior; busy session dialogs remain non-dismissible. Local non-interruptible import steps paint a disabled Cancel state before computing. Reduced-motion mode stops the indeterminate animation, and forced-colors mode restores the native bar.

## 9. Responsive interface, help and About

```mermaid
flowchart TD
    Start(["Open Geo Editor"]) --> Map["Frame Australia in the uncovered map area<br/>adjust scale placement to available space"]
    Start --> Layout{"Available space?"}
    Layout -->|"wide"| Wide["Labelled header/table actions<br/>full map toolbars and zoom buttons"]
    Layout -->|"compact or mobile"| Compact["Icon-only actions where needed<br/>mobile tools open with a hold<br/>mobile filter dialog and pinch zoom"]
    Sidebar(["Layers toggle"]) --> Panels["Animate collapse or expansion<br/>keep help accessible"]
    Resize(["Drag Layers edge or table divider"]) --> Frame["Batch size writes once per animation frame<br/>update panel offsets without geometry scans"]
    Frame --> Release["Release, cancel or lose focus<br/>flush the latest size and refresh geometry<br/>and labels for the final uncovered area"]
    Folder(["Folder chevron or zoom glyph"]) --> FolderAction["Expand or collapse children, or zoom to folder<br/>no button box; preserve focus and hit targets"]
    Help(["Question-mark button"]) --> Guide["Short editing guide<br/>warn about deletions and unsaved work"]
    Title(["Geo Editor heading"]) --> About["About dialog<br/>Australia-facing globe and app heading<br/>Imagined by Joseph Malicdem<br/>Version 3.9 / November 2026"]
    About --> Feedback["Send feedback<br/>open email draft to<br/>joseph.malicdem@team.telstra.com<br/>subject: Geo Editor Feedback"]
    About --> Close["Close button or Escape<br/>return focus to heading"]
```

Theme preference is remembered. Tooltips, radio selection, filter-clear reveals and notifications use the current theme and respect reduced-motion preferences where motion is used. Work remains in memory until downloaded; the About dialog does not send email automatically.
