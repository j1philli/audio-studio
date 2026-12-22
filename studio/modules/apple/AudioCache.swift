import Foundation

// Only regenerable renders and conversions are eligible. Originals and exports are outside this inventory.
final class StudioAudioCache {
    private let engine:StudioAudioEngine
    init(engine:StudioAudioEngine) { self.engine = engine }
    func inspect(_ request:[String:Any],prune:Bool) throws -> [String:Any] {
        let limit = (request["limitBytes"] as? NSNumber)?.int64Value ?? 536_870_912
        guard limit >= 67_108_864,limit <= 4_294_967_296 else { throw engine.fail("Choose an audio cache budget between 64 MB and 4 GB.") }
        var protected = Set<String>()
        for plan in request["plans"] as? [[String:Any]] ?? [] {
            for clip in plan["clips"] as? [[String:Any]] ?? [] {
                guard let src = clip["src"] as? String else { throw engine.fail("The active audio plan is incomplete.") }
                // A recording the mix reads in place needs no converted copy: one made by an older build can go.
                if engine.plain(try engine.resolve(src)) { continue }
                protected.insert("normalized/" + engine.normalizedName(src))
            }
        }
        for path in request["protect"] as? [String] ?? [] {
            guard path.isEmpty || path.hasPrefix("app:/data/mixes/") || path.hasPrefix("app:/data/exports/") else { throw engine.fail("Invalid protected audio cache path.") }
            if path.hasPrefix("app:/data/mixes/") {
                let name = String(path.dropFirst("app:/data/".count))
                protected.insert(name)
                if name.hasSuffix(".wav") { protected.insert(String(name.dropLast(4)) + ".json") }
            }
        }
        struct Entry { let url:URL;let key:String;let bytes:Int64;let modified:Date;let protected:Bool }
        var entries:[Entry] = [],total:Int64 = 0,pinned:Int64 = 0
        for folder in ["mixes","normalized"] {
            let directory = engine.data.appendingPathComponent(folder,isDirectory:true)
            guard FileManager.default.fileExists(atPath:directory.path) else { continue }
            let files = try FileManager.default.contentsOfDirectory(at:directory,includingPropertiesForKeys:[.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey,.contentModificationDateKey])
            guard files.count <= 50_000 else { throw engine.fail("The audio cache exceeds its safe scan bound. No originals were touched.") }
            for url in files {
                let name = url.lastPathComponent,stem = url.deletingPathExtension().lastPathComponent
                guard ["wav","json"].contains(url.pathExtension),stem.count == 64,stem.allSatisfy({$0.isHexDigit}) else { continue }
                let values = try url.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey,.contentModificationDateKey])
                guard values.isRegularFile == true,values.isSymbolicLink != true,let size = values.fileSize,let modified = values.contentModificationDate else { continue }
                let key = folder+"/"+name,bytes = Int64(size),isProtected = protected.contains(key)
                total += bytes;if isProtected { pinned += bytes }
                entries.append(Entry(url:url,key:key,bytes:bytes,modified:modified,protected:isProtected))
            }
        }
        let cutoff = Date().addingTimeInterval(-86400)
        var remaining = total,freed:Int64 = 0,removed = 0
        // A rendered WAV and its report are one cache item: keep/remove them together.
        let grouped = Dictionary(grouping:entries,by:{ entry in entry.key.hasPrefix("mixes/") ? String(entry.key.dropLast(entry.url.pathExtension.count+1)) : entry.key })
        let candidates = grouped.values.filter { group in group.allSatisfy { !$0.protected && $0.modified < cutoff } }.sorted { left,right in (left.map(\.modified).max() ?? cutoff) < (right.map(\.modified).max() ?? cutoff) }
        // Unpinned items made in the last day: kept by the one-day rule alone, so trimmable once they are a day old.
        let recent = grouped.values.filter { group in !group.contains(where:\.protected) && group.contains { $0.modified >= cutoff } }.reduce(Int64(0)) { sum,group in sum + group.reduce(Int64(0)) { $0+$1.bytes } }
        for group in candidates {
            if remaining <= limit { break }
            if prune {
                var unchanged = true
                for entry in group {
                    let current = try entry.url.resourceValues(forKeys:[.fileSizeKey,.contentModificationDateKey,.isSymbolicLinkKey])
                    if current.isSymbolicLink == true || current.fileSize != Int(entry.bytes) || current.contentModificationDate != entry.modified { unchanged = false;break }
                }
                if !unchanged { continue }
                for entry in group { try FileManager.default.removeItem(at:entry.url) }
            }
            let bytes = group.reduce(Int64(0)) { $0+$1.bytes }
            remaining -= bytes;freed += bytes;removed += group.count
        }
        return ["ok":true,"error":"","bytes":total,"protectedBytes":pinned,"recentBytes":recent,"canFree":freed,"removed":prune ? removed : 0,"freed":prune ? freed : 0,"remaining":prune ? remaining : total,"limit":limit]
    }
}

// App-owned export copies are separate from user-saved files and original recordings.
extension StudioAudioCache {
    func exports(_ request:[String:Any],prune:Bool) throws -> [String:Any] {
        let keep=(request["keep"] as? Int) ?? 3
        guard [0,3,10].contains(keep) else { throw engine.fail("Choose Last 3, Last 10 or Everything for app export copies.") }
        let directory=engine.data.appendingPathComponent("exports"),manager=FileManager.default
        guard manager.fileExists(atPath:directory.path) else { return ["ok":true,"error":"","bytes":0,"count":0,"canFree":0,"removed":0,"freed":0,"kept":0] }
        let urls=try manager.contentsOfDirectory(at:directory,includingPropertiesForKeys:[.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey,.contentModificationDateKey])
        guard urls.count<=10_000 else { throw engine.fail("Export copies exceed their safe scan bound.") }
        struct Entry { let url:URL;let base:String;let bytes:Int64;let modified:Date }
        var entries:[Entry]=[]
        for url in urls {
            let name=url.lastPathComponent
            guard name.range(of:"^episode-[A-Fa-f0-9]{8}\\.(wav|mp3)(\\.attribution\\.txt)?$",options:.regularExpression) != nil else { continue }
            let values=try url.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey,.contentModificationDateKey])
            guard values.isRegularFile==true,values.isSymbolicLink != true,let bytes=values.fileSize,let modified=values.contentModificationDate else { continue }
            let base=name.hasSuffix(".attribution.txt") ? String(name.dropLast(".attribution.txt".count)) : name
            entries.append(Entry(url:url,base:base,bytes:Int64(bytes),modified:modified))
        }
        let groups=Dictionary(grouping:entries,by:{$0.base}).values.sorted{($0.map(\.modified).max() ?? .distantPast)>($1.map(\.modified).max() ?? .distantPast)},protected=Set((request["protect"] as? [String] ?? []).map{String($0.split(separator:"/").last ?? "")}),cutoff=Date().addingTimeInterval(-86400)
        var freed:Int64=0,removed=0
        for (index,group) in groups.enumerated() {
            if keep==0 || index<keep || group.contains(where:{protected.contains($0.base)||protected.contains($0.url.lastPathComponent)||$0.modified>=cutoff}) { continue }
            var unchanged=true
            for entry in group { let current=try entry.url.resourceValues(forKeys:[.isSymbolicLinkKey,.fileSizeKey,.contentModificationDateKey]);if current.isSymbolicLink==true || current.fileSize != Int(entry.bytes) || current.contentModificationDate != entry.modified { unchanged=false;break } }
            if !unchanged { continue }
            if prune { for entry in group { try manager.removeItem(at:entry.url) } }
            freed+=group.reduce(Int64(0)){$0+$1.bytes};removed+=1
        }
        return ["ok":true,"error":"","bytes":entries.reduce(Int64(0)){$0+$1.bytes},"count":groups.count,"canFree":freed,"removed":prune ? removed:0,"freed":prune ? freed:0,"kept":prune ? groups.count-removed:groups.count]
    }
}

extension StudioAudioCache {
    // A fresh, bounded filesystem scan in one bridge call; no stale existence cache.
    func mediaStatus(_ paths:[String]) throws -> [String:Any] {
        guard paths.count<=2000 else { throw engine.fail("Too many recording paths to check.") }
        let root=engine.data.resolvingSymlinksInPath().standardizedFileURL.path+"/"
        for src in Set(paths) {
            guard src.hasPrefix("app:/data/"),src.count<=2048 else { throw engine.fail("Invalid recording check path.") }
            let url=try engine.resolve(src)
            guard url.resolvingSymlinksInPath().standardizedFileURL.path.hasPrefix(root) else { throw engine.fail("A recording path points outside the app.") }
            do { let values=try url.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey]);if values.isRegularFile != true || values.isSymbolicLink==true || (values.fileSize ?? 0)<=0 { return ["mediaStatus":true,"available":false] } }
            catch let error as NSError { if error.domain==NSCocoaErrorDomain && [NSFileNoSuchFileError,NSFileReadNoSuchFileError].contains(error.code) { return ["mediaStatus":true,"available":false] };throw error }
        }
        return ["mediaStatus":true,"available":true]
    }
}
