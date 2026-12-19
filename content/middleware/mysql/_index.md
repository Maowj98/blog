---
aliases: ["/mysql/"]
title: "MySQL 源码"
description: "从一条 SQL 的完整调用链与 InnoDB 页/表空间世界观起步，经 B+树索引与 row_search_mvcc 的回表代价、事务与 MVCC 可见性（ReadView 判据与版本链）、redo/checkpoint 与崩溃恢复（WAL 流水线、mtr、RPO 合同）、binlog 与两阶段提交（ordered_commit 组提交、崩溃裁决树、sync_binlog 九宫格、ROW 格式与 GTID），逐层展开锁与复制的 MySQL 源码主线，按 weight 顺序跟读。"
weight: 22
---
